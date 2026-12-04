# Changelog - API Changes

## Unreleased

### Fixes found while checking the methods' doc comments

- **`auth.extIdCores` is refused inside a batch call or over socket.io** (`invalid-operation`), as the
  address lookups are: through them, the per-address budget of `POST /reg/ext-id/cores` did not apply,
  and one request could test whether many blinded ids are claimed.
- **The notice of an administrator's release of an external id is not mailed to an address another
  account holds now** (an account restored from an older backup): `notified: 'audit-only'`, as the
  password reset and the MFA change notice already do.
- **`accesses.getOne` with `includeHistory`**: an app or shared access reading its own access got the
  `history` rows' `clientData` with the credentials in URLs that another account stamped there (a consent
  peer's endpoints); they are now removed there too, as on the head row and an older serial.
- **Webhook scopes resolved again** (after a stream is created, moved, trashed or deleted, or after the
  webhook's access changed): only a scope the access is refused now (an error answer below 500) is
  dropped. Any other failure (storage, an unexpected error) dropped the scope too, for good, and could set
  the webhook `inactive`; it is now logged and the stored scopes are kept.
- **`events.get` reading the account and local stores together** (a personal access, or an access holding
  a permission on an account field, with `*` or ids of both): a counterparty access now reads a chat's
  `sentBy` in the shape the group forwards on that path too, as when only local streams are read.
- **`events.get` with a personal access and no limit** (a time range: `fromTime` / `toTime` without
  `limit`): the local store was read whole into the server's memory before the answer started, to merge
  the account events into it. It is now streamed, the account events merged in order; same events, same
  order, `skip` applied to the merged sequence.

### Review fixes and decisions on the methods (2026-12-04)

- **Webhook and notification scopes**: an invalid `content` or `clientData` condition in a scope is refused
  400 `invalid-parameters-format` (as by `events.get`), at `webhooks.create` and `webhooks.update`; both
  answered 500. `webhooks.update` now answers any refusal of its scopes as such (it wrapped every error into
  500). A store failure while a scope is prepared fails the call instead of leaving it waiting. When the
  scopes of an account's webhooks are resolved again, a webhook whose scopes fail for a reason other than a
  refusal keeps them and the other webhooks are handled all the same (the first failure is logged).
- **Behaviour change: a webhook or socket.io notification scope cannot name a CMC or account-delegation
  internal stream** (`:_cmc:_internal…`, `:_delegation:_internal…`, as a bare id, `streamId`, `any` or
  `all`, with or without the do-not-expand marker `#`): refused 400 `invalid-parameters-format` at `webhooks.create` / `webhooks.update` and when a socket
  sets its scopes. `events.get` never returns those records, and a scope's match (with its content
  conditions) told about them. A stored webhook scope on one is dropped at the webhook's next rescope (a
  stream change, an update of its access), logged; a webhook left without scopes is set `inactive`.
- **Behaviour change: a delegated personal access (account delegation) may update, delete or test only the
  webhooks it created** (those of the accesses it created): on the owner's webhooks `webhooks.update`,
  `webhooks.delete` and `webhooks.test` answer 403 `forbidden`, as `webhooks.rotateSecret` already did. It
  still lists and reads every webhook (URL credentials reduced). The owner's own access is unchanged.
- **The OAuth review decision mail is not sent to an address another account holds now**, as the other
  mails to an account's stored address (`notified.mail: false`).
- **Behaviour change: `events.getOne` on a deletion record** (no streams kept) answers 404
  `unknown-resource` to an access that does not read the whole store, as the deletions listing leaves such
  records out for it; it answered `{ id, deleted }` (or `{ id, modified }` with `includeHistory`) to any
  token of the account. The personal access and an access reading `*` are unchanged. An event the access
  cannot read is still answered 403 `forbidden` (kept: ids are random).
- **A CMC counterparty on the same core is reached in-process** by the `accesses.update` scope-update
  notice, the consent-grant revocation notice of a delegation detach and the group-member sweep, as the
  `accesses.delete` revocation already was: a core that cannot reach its own public URL (or whose peer
  rules refuse it) no longer loses those notices.
- **An in-process CMC delivery** (to an account of the same core) answers a body that is not JSON 400
  `invalid-request-structure`, and any other failure that is not an API error 500 `unexpected-error`
  without its message (logged), as the HTTP route does; it answered 500 with the raw message.
- **`events.get` reading the account and local stores together, with a limit** (the default call of a
  personal access): the local store is streamed too, at most `skip + limit` events read, the account events
  merged in order; it was read into memory first. Same events, same order. As on every other `events.get`
  path, a store failure after the answer started ends the answer early instead of a clean error.
- **Behaviour change: `GET /reg/cores?email=` (`auth.cores` by email) answers a core URL only**, never an
  API endpoint naming the account: on a multi-core platform the core of the account holding the address (as
  before), otherwise this core's own URL, for a known address as for an unknown one. A single core in
  cleartext mode answered `ApiEndpoint` of the account (its username), and in hashed mode 404 for a known
  address. No client of the reference apps or `pryv` (lib-js) reads the username from it; the username
  recovery routes (`/reg/{email}/username`, `/uid`) are unchanged. Lookups by username are unchanged.
- **Behaviour change: the refusals of `account.externalIds.claim` / `.replace` (409
  `external-id-already-claimed`) count in the external-id probe budget whatever the transport** (HTTP, a
  batch call, socket.io; they counted on the HTTP route only), per client address as before and now per
  account too: 10 a minute each, past which the claim is refused 429 `too-many-attempts` before it runs.
  A successful claim does not count.

### CMC: an accept through an invite link is answered once handled (behaviour change)

- **Behaviour change, no wire change.** A core now handles an accept delivered through an invite link before it
  answers the delivery (up to 5 s; past that it answers and finishes in the background, as before). When the accepting
  side's trigger reads `completed`, a single-use link normally already reads `consumed` (`access-info` of the link,
  `clientData.cmc.capability.state`), the invite `accepted`, and the back-channel is in place. Before, the answer went
  first and the link could still read `open` for a moment after the accept completed, for seconds on a core that had
  just restarted. A second accepter was refused in that window all the same: this was a display lag only.
- Accepting can take slightly longer to complete on the accepting side, since it now includes the requester's
  handling.
- With a requester core of an earlier release, or a slow one (past the 5 s), `consumed` can still follow `completed` by
  a moment: clients that check it right after an accept should poll briefly.
- A waiting delivery holds one of the requester account's in-flight call slots (and one of the link's access) for up
  to the 5 s; at most 6 deliveries per account wait at a time in one API process, the next ones are answered at once
  as before.
- An accept the requester's core refuses (identity or grant check) is still answered 201, as before: the outcome is
  recorded on the requester's side only.
- On the accepting side, a redelivery of an accept whose earlier answer was lost (a cut connection, a timeout, a
  5xx) that meets a consumed link while its grant has no back-channel yet no longer deletes the grant: the earlier
  delivery may be the one that consumed the link, so the trigger is retried (new failure reason
  `cmc-handler-accept-awaiting-pairing`, retryable) and completes once the back-channel arrived. A grant still unpaired
  when the retries run out is released as for any final failure. This heals a cut delivery whose handling went on
  on the requester's side (a timeout, a proxy cut); a requester worker killed between consuming the link and writing
  the back-channel (a stop past its bound) still ends, after the retries, with the grant released.

### Platform configuration: sign-in pages, allow-lists and the portal's address in the platform store

Operators: these settings can be changed once for the whole platform, from the portal or
`bin/platform-config.js`, and apply at once on every core (no restart). Nothing changes until a value is
written: the files are read as before.

- **New keys of `/system/admin/platform-config`** (all `appliesAt: live`): `service.account`,
  `auth.passwordResetPageURL`, `auth.emailVerificationPageURL`, `access.defaultAuthUrl`,
  `access.trustedAuthUrls`, `access.returnOrigins`, `access.logoHosts`, `oauth.consentUrl`,
  `oauth.logoHosts`, `portal.site`, `portal.url`, `portal.cors.allowedOrigins`,
  `portal.customCapabilities`. The empty string is "none" for `oauth.consentUrl`, `portal.site`,
  `portal.url` and `access.returnOrigins`. All but `portal.customCapabilities` are `ownerOnly`
  (`config:security`) and need a recent second factor; the two `oauth.*` ones also need
  `oauthClients:write`. An address no browser opens (a port out of range, a control character,
  credentials) is refused; `oauth.consentUrl` must be ASCII (percent-encoded).
- **Lockout guard:** a `PUT` (also with `validateOnly`) or `DELETE` of `portal.site`, `portal.url` or
  `portal.cors.allowedOrigins` after which the core would no longer accept the request's own `Origin`
  is refused: 409 `would-lock-out`, `data: { key, origin }`. Not for the admin key, a request without
  `Origin`, nor a page of the core's own origin. It speaks for the core that answers.
- **A stored value a core cannot apply is not loaded on it** (it keeps its own and its list says why,
  `notApplied`): a `portal.site` that core does not list in `hostedSites`, `portal.site` and
  `portal.url` both set, `oauth.consentUrl` without that core's `oauth.stateKey`, and any value the boot
  checks of the key's area refuse. A row never makes a core's configuration invalid.
- **`POST /system/admin/platform-config/seed`** (`config:write`, always a recent second factor), body
  `{ keys: [...] }`: copies this core's local values of these keys into the store where no row exists
  (`bin/platform-config.js seed`, through the API), under the lockdown, permission, owner and pin
  refusals of a write of each key (nothing is written when one is refused). The checks of the values
  across keys and the lockout guard are not run: what this core reads does not change, but what the
  other cores read can. Answers `{ written, skipped: [{ key, reason }], entries, rev }`; recorded as
  `system.platformConfig.seed` with the values. Skipped, also by the command: a key whose local value
  is null or empty, or is the default the release ships (as a row it would replace what another core's
  files set), or does not match the schema.
- **`access.defaultAuthUrl`, `access.trustedAuthUrls` and `access.logoHosts` are now classified
  platform-wide** in the effective configuration (`access.returnOrigins` was): its `platform` digest
  changes once, and cores whose files differ on them now show as different.
- `bin/oauth-client.js` reads `oauth.logoHosts` as the running core does (the platform store's value
  where there is one).
- **Operator action:** the `gitops` lockdown profile lists the new keys: copy it again on cores that
  use it (on a rollback to an earlier release, remove them: it does not know them). A core of an earlier
  release ignores the new rows.

### Mail templates that carry a one-time secret (BREAKING, Security)

Mail templates that carry a one-time secret (password reset, address verification, welcome, registration
code, account transfer) can now be written or removed only by an administrator holding `config:security`,
with a recent second factor. In such a template a secret variable (`*_TOKEN`, `*_CODE`, `*_LINK`,
`*_SECRET`, `*_KEY`, or the suffix alone as `CODE`) may only be printed as text standing alone or, for a link, as
the whole `href` of an `a`; the address of a link counts as printed at its end (the text alternative shows it
there); raw HTML, `style` and form tags are refused there, and literal links and images must point at the
platform's own hosts or at a host listed in `services.email.templateLinkHosts`. In every template, tags that
load external resources are now also refused when written as raw HTML. A stored template that does not comply
is no longer skipped: for the mails the release ships, the shipped template is sent in its place and the core
says so at start. Run `node bin/mail.js templates validate` after the upgrade.

- **BREAKING for a client that edits these templates as `operator`:** `PUT` / `DELETE
  /system/admin/mail/templates/:type/:lang/:part` answer 403 `forbidden` with `data.permission:
  'config:security'`, or `data.stepUp: true` to an owner without a recent second factor. The types are the
  ones named by `services.email.resetPasswordTemplate`, `verifyEmailTemplate`, `welcomeTemplate`,
  `emailChallengeTemplate`, `accountTransferNamedTemplate` and `accountTransferClaimTemplate`, their default
  names, and any type whose source, or a stored row, prints a secret variable. The admin key is unchanged.
- New refusals on `PUT` (400 `invalid-parameters-format`, `data.problems`): the rules above; in every
  template, also the `form` tag, `on...` attributes, dotted variables (`#{USERNAME.x}`: no variable has
  properties), a void tag (`br`, `img`...) with content, and a source above 65536 characters.
- **BREAKING for a custom template of the account transfer notices to the holder** (`started`, `cancelled`,
  `lapsed`, `completed`): `CLAIM_LINK` and `DECLINE_LINK` are now always empty there (they are the
  beneficiary's, and are given to the `claim` and `named` mails only). The shipped templates never printed them.
- A mail template that fails to render fails its send only; it could also end the worker.
- `PUT` accepts `validateOnly: true`: the same permission (no second factor asked), every check, nothing
  stored nor recorded (`system.mailTemplates.validate`); answers `{ valid, problems, warnings, sensitive,
  secretLocals, hosts, stepUp }`. A core of an earlier release ignores it and writes.
- `GET /system/admin/mail/templates` also answers, per row, `sha256`, `sensitive`, `secretLocals`, `inUse`,
  `problems` and `warnings`.
- New key `services.email.templateLinkHosts` (list of host names, default empty, files only). An entry may
  also be `*.example.com` (any one label under that domain: list it only for a domain whose every name is
  yours). `*` alone, a wildcard on a top-level domain, a common second-level one (`*.com`, `*.co.uk`), a
  well-known hosting domain (`*.github.io`) or an IP address, or an entry that is not a host name refuses the
  boot and `check-config` (a guard against a slip, not a full list). The host of a page address is listed
  only when it is a host name.
- Templated addresses: in any template, an `href` or a `src` may be a backtick literal holding variables,
  `` a(href=`https://${USERNAME}.pryv.me/`) `` (Pug does not replace `#{...}` in an attribute); never a
  secret variable. In a template that prints a secret, only of an `a` or an `img`: `https://` (or `http://`)
  is written out (a backtick `mailto:` or `cid:` is refused), a variable in the host is `USERNAME` as a whole
  label, the host with that label read as `*` must be allowed (under `dns.domain`, also deeper, as
  `www.${USERNAME}.<domain>`; a `*.domain` entry of `services.email.templateLinkHosts` for the first label
  only), other variables follow in the path, the query or the fragment only, and no user part, port, encoded
  or non-ASCII character is accepted in the host; a quoted address holding `${...}` is refused (Pug prints it
  as it is). A link that must carry a credential carries a one-time shared-secret key (`POST
  /shared-secrets`), never a long-lived token: secrets stay limited to the link forms above.
- The password-reset mail is also given `USERNAME`; a test mail (`send-test`) gives `USERNAME` the fixed
  name `sample` (it gave the recipient's name or `send-test`, in lower case only) and `EMAIL`. A variable a
  mail is not given prints `undefined` in a templated address: `undefined` is now refused as a new username.
- `bin/mail.js templates validate` also lists what replaces a refused row, the templates of these mails that
  are not the shipped ones, and the addresses of other hosts in their text (same exit codes); `templates set`
  says when a template prints a secret and which hosts it names.
- `bin/migrate-platform.js` copies the templates that are not allowed and reports them (it left them behind):
  the target sends the shipped ones in their place.
- The platform trail's record of a write also holds the digest of the row it replaces or removes, whether
  the template is sensitive, its secret variables and its hosts (never the text).
- Every core of a platform must run this release for the rule to hold: a core of an earlier one still accepts
  an `operator`'s edit, which the upgraded cores then check when they send.

### Size limits on stored fields (on by default) and optional account quotas

**Behaviour change.** New writes are now refused when a field is larger than a configurable limit. What
is already stored is not touched: larger items stay readable, can be trashed, deleted and updated, and
only an update that makes the field larger is refused.

- An event's `content`: 10 MiB (`limits.events.maxContentBytes`), its `clientData` and `description`:
  64 KiB each (`limits.fields.maxClientDataBytes`, `limits.fields.maxDescriptionBytes`); a stream's and
  an access's `clientData`, and one profile set (`profile.update`, `profile.updateApp`): 64 KiB. Sizes
  are the UTF-8 bytes of the JSON (of the text for a description); on an update, of the merged
  `clientData` or profile set. Past one: 400 `invalid-parameters-format`, with `data.field` (`update` for
  a profile set) and `data.maxBytes`.
- An access's `permissions`: 1000 entries as sent (`limits.accesses.maxPermissions`), on
  `accesses.create`, `accesses.update` and `accesses.checkApp`; same answer with `data.maxItems`. An
  event's attachments: 100 files (`limits.events.maxAttachments`), 400 `invalid-operation` with
  `data.maxAttachments`.
- `0` turns a limit off. Apps storing pictures or other media as base64 in `content` (`picture/base64`)
  can pass 10 MiB: use an attachment, or have the operator raise the limit (up to `uploads.maxSizeMb`).
  Client-side encrypted payloads in `content` count as sent: base64 makes them 4/3 of the plain size.
- Operators: `node bin/admin.js limits report [--account <userId|username>] [--assume <limit>=<value>]...
  [--json]` lists, per account of a core, what is stored above each limit and the quota figures, before or
  after the upgrade. Read-only, usernames and counts only.
- **Boot check:** every `limits.*` key (the ones that existed before included) must be an integer >= 0,
  or the start is refused; `bin/check-config.js` says it beforehand. Until now an invalid value silently
  became the default. A key under `limits` that is no setting is a warning.
- Storage engines kept elsewhere: the `baseStorage` interface goes to **version 3**, two new required methods on
  the accesses collection (`countHeld`, `permissionCounts`) and one on every collection (`fieldSizes`); an engine
  declaring 2 is refused at start, as any version mismatch. The data store additions (`getLocalUsage`,
  `countLocalEvents`, `getLocalSizes`) are optional: with `maxEvents` or `maxAttachmentBytes` set and a local store
  without the first two, the server refuses to start (the master stops, naming the key and the methods); with no
  quota nothing changes. See `storages/interfaces/README.md`.
- The client-side restore of `@pryv/account-backup` goes through the API: it meets these limits and
  quotas. An owner restoring larger items asks the operator to raise the limit meanwhile. Restores with
  `bin/backup.js` are not concerned.

**New, off by default: account quotas.** `limits.account.maxEvents`, `maxAttachmentBytes`, `maxAccesses`
(0 = none). Past one, creating an event, attaching a file or creating an access answers 403
`quota-exceeded` (`data.quota`: `events`, `attachmentBytes` or `accesses`; `data.limit`). Not a missing
permission: something must be deleted, or the operator asked. Set the same values on every core.

- **What keeps working:** reads, updates, trash, deletions, account settings, logins.
- **Ending a relationship is never refused for the quota.** On a full account these still pass, small (16 KiB)
  and in bounded number: a `consent/revoke-cmc` naming a relationship the account holds and a
  `consent/invalidate-link-cmc` naming a link still open (20 stored per relationship or link), a
  `consent/refuse-cmc` (1000 stored). What a counterparty delivers passes too: each type up to 100 stored
  deliveries of 256 KiB at most per relationship (or per link, for a refusal). Past a bound, delete earlier
  ones, or end the relationship by deleting its access (`accesses.delete`, never refused). An update turning such an
  event into another one (another type, other streams, another content, a larger size) is judged like a
  creation while the account is above its quota: 403 `quota-exceeded`.
- **What counts:** live events (trashed included), the files attached to them, app and shared accesses
  (expired ones included, and those made for relationships and OAuth consent grants). Not counted: sign-in
  and OAuth sessions, the platform's own accesses, account fields, events of other stores (managed, custom).
- **Approximate:** an account can end above by the calls processed at once, and by what the other API workers
  accept within 5 seconds (1 second for files). Room freed by a deletion shows within 5 seconds.
- **Not a bound on storage:** updates always pass, history versions (`versioning.forceKeepHistory`) and
  deletion records do not count.
- `account.get` returns `quotas` (`{ events: { limit, used }, ... }`, `used` counted up to one above the limit
  for events and accesses) when one is set; left out when a figure cannot be counted.
- **OAuth consent on a full account:** refused before anything is written or withdrawn, 403 `access_denied`
  with `reason: "quota-exceeded"` (an app-account consent needs room for one event, a registry client's first
  consent for one access; a consent reusing the client's grant needs none; one replacing it needs none more,
  and is refused, the grant kept, only while the account is above its quota). A consent the
  publisher's account has no room to receive leaves no relationship.

### Fix (CMC, delegation): an access updated since can still be named, revoked and offboarded

After an `accesses.update` the API returns an access's id as `<base>:<serial>`. Several consent paths compared
that id with the stored base id and did not find the access:

- **A consent could not be withdrawn through `consent/revoke-cmc`** once its access had been updated (a scope
  change, a rename), with the id as `accesses.get` returns it: the trigger failed
  (`cmc-revoke-counterparty-access-not-found`), by the accepter, the requester, a group removing a member or a
  member leaving (since 2.0.0-rc.10; `accesses.delete` was not affected). The base id now designates the access:
  a revoke ends the relationship whatever the serial, an outdated one included. The write gate judges that same
  access: a writer that may not revoke it gets `403` `cmc-revoke-forbidden` at once (it was stored and failed).
- **A membership narrowed by `accesses.update` swept nothing** (since 2.0.0-rc.53): the accesses minted for the
  member on patients' accounts, for the teams dropped, lived until their own expiry. They are deleted again and the
  sweep is recorded (reason `narrowed`). For a membership narrowed on an earlier release: the member keeps those
  accesses until each expires (at most `cmc.memberAccess.maxTtl` after it was made), the periodic pass does not end
  them; any later `accesses.update` of the membership (a rename is enough), or revoking it, does.
- **A member access the patient had updated on its own account was not deleted by an offboarding** (the patient's
  core answered `409 stale-resource`; residual until its expiry), and a sweep could take one it failed to delete for
  gone. It is deleted under its current id, and looked for by its base id. The member access ask records and answers
  the base id.
- **`consent/scope-update-cmc`** takes `accessId` with its current serial (it was refused with
  `cmc-scope-update-target-not-counterparty`) or none; an id read before a later `accesses.update` or scope update of
  the grant fails with `stale-access-id`, nothing changed.
- **`delegations.detach`**: `keepAccessIds` takes the ids as `accesses.get` returns them (a grant updated since
  made the whole call fail with `delegation-invalid-keep-list`, the delegate stayed). **Behaviour change:** the id must
  be the grant's current one, as for `accesses.update`: with its serial once updated, bare only when never updated.
  Otherwise the call is refused with that same id, `data: { accessId, currentSerial }`, nothing changed (read the
  grants again, or keep none): a delegate could widen a grant after the owner reviewed it. A grant updated while the
  call runs is not kept. Detaching with an empty list is never refused for this.
- **Access references**: a serial is read in plain decimal digits only (`<base>:1e0`, `<base>:0x1`, `<base>: 1` were
  taken for serial 1 by every method that takes an access id).

### CMC scope updates version the access

- **Behaviour change: a scope update raises the grant's serial, as `accesses.update` does.** A `consent/scope-update-cmc`
  that changes the grant's permissions (self-initiated, or accepting a scope request), and the repair of a relationship
  access whose permissions differ, wrote in place: the id did not change and the version before was lost. The id now
  becomes `<base>:<serial + 1>`, the version before is in the access's history, `modified` / `modifiedBy` name the
  access that wrote the trigger, and `accessesChanged` / `accessUpdated` are sent. A client that keeps the grant's id
  across a scope update gets `409 stale-resource` from `accesses.update` / `accesses.delete`: read the access again
  (the trigger's `accessId` stays the base id, the new `accessRef` is the current id, and a `consent/revoke-cmc` takes any
  serial). Tokens are unchanged. The plugin's own marks on an access do not raise its serial. Versions before this
  release are not recreated.
- **For implementers, before upgrading the platform.** Only an owner's `accesses.update` changed the id of a consent
  grant so far; a scope update, the common path, now does. An app is concerned when it (1) keeps the id of a relationship
  access and later compares it, with `===`, with what `accesses.get`, `access-info` or a revocation lists: compare the part
  before `:`; (2) passes the `accessId` of a scope-update trigger, or lib-js `newDataGrantAccessId`, to
  `accesses.update` / `accesses.delete`: use `accessRef`, or read the access again; (3) uses `@pryv/cmc` up to 3.26.0:
  `revocationMatches` and `listSweeps({ membershipAccessId })` do not match the id of an updated access, upgrade it
  first. Revoking, events, tokens and everything a counterparty's core holds are not concerned.
- **Two scope updates decided on the same version** (naming one serial): one applies, the other fails with
  `stale-access-id` (before: both applied, the last one won).
- **The accesses made through the grant** by the counterparty (a group member's access among them) are narrowed with
  it by a scope update, each as a new version, and deleted when nothing is left. **Security:** they kept the reach the
  person had withdrawn, until their own expiry or the end of the relationship.
- **The outcome fields of a scope update** (`applied`, `accessRef`) are the server's: a value the client writes is dropped,
  at create and at update.
- **The webhooks made with the grant** are re-scoped by a scope update, as by `accesses.update`.
- **A scope update delivered again by the retry loop** no longer writes the permissions again once an attempt has:
  it undid a change made to the grant between the two attempts.
- **A scope update of a grant deleted meanwhile** fails (`cmc-scope-update-target-not-counterparty`); it rewrote the
  deletion record and told the counterparty it was applied.

### `accesses.update` narrows what an app access manages

- **Behaviour change: narrowing an `app` access is no longer refused because shared accesses it manages would be
  wider** (it was `invalid-operation`, "would orphan managed shared accesses", `data.offendingChildren`). They are
  narrowed with it to what it still reaches, each as a new version (`modifiedBy: system`, an `accesses.changed` audit
  record, cause `grant-changed`), and deleted when nothing is left (a deletion is not undone by widening the app
  access again). Same rule as a consent scope update: a person
  narrowing a consent is no longer blocked by the accesses the counterparty made. An expiry the managed accesses
  would outlive is still refused. If one of them cannot be written, the update is written and answered `400`
  `invalid-operation`, `data: { id: 'managed-accesses-not-narrowed', accessIds }`: sending it again with the new id
  finishes it. Adding a feature restriction to an app access also reaches the shared accesses it manages; lifting it
  on the app access later does not lift it on them.
- A scope update in the same case fails with `cmc-scope-update-narrowing-incomplete` (`failure.detail = { accessId,
  accessIds }`): the grant is already changed, the accesses listed are not narrowed yet; the retry narrows them.

### `accesses.update`: two updates of one version

- Two `accesses.update` of the same access at the same time, or one overlapping a scope update, could both be written
  under one serial. The second is now refused as if it had come after: `409 stale-resource`, `data: { provided,
  currentSerial }`, nothing written (`404 unknown-resource` when the access was deleted meanwhile). The history row and
  the new version are written together, so an update that fails leaves no history row.

### Consent offers and links

- **Behaviour change: an offer's `requesterMeta` is bounded when written** (`consent/request-cmc`): `displayName`, `appId`
  and `username` 200 characters, `appUrl` 2048, `host` 253, any other string 1000, 8 KB of JSON in all; larger is
  refused with `cmc-invalid-event-content`. Offers already written, and those of another core, are read as before.
- **`consent/invalidate-link-cmc`** is validated when written, as the other consent events: `capabilityId` a non-empty
  string, `reason` (optional) a localized text. Otherwise `400 cmc-invalid-event-content`.
- **OAuth: `GET /oauth2/authorize` reads a consent offer through the guarded client** used for every counterparty (no
  private, loopback or reserved destination, https only unless `cluster.allowInsecurePeerUrl`, no redirect, name
  pinned; the platform's own host names always allowed). **Behaviour change:** an offer published on a private network needs its host in `cmc.allowedPrivateHosts`;
  otherwise `invalid_scope`.

### Username in the host, urlencoded `_json`

- **Account names that begin a route name** (DNS-style platforms): on its own host, an account whose name
  is the start of a path (e.g. `profi` and `/profile/public`, `acces` and `/accesses`) was taken for being
  in the path already, and the request was read as another account's. Only a first path segment equal to
  the username (without regard to case) is now left as it is. A path beginning with another account's
  longer name on an account's host (`alice.<domain>/alice2/events`) is therefore no longer read as that
  other account.
- **New usernames that are the first segment of an account route** are refused as reserved words are:
  `access-info`, `accesses`, `delegations`, `events`, `oauth-apps`, `oauth-publisher`, `shared-secrets`, `streams`,
  `webhooks` (`account`, `profile` and the others already were). On its own host such an account's
  `/events` is read as its root. An existing account of that name keeps working by path and restores.
- **A form body holding `_json` more than once** is refused (400 `invalid-request-structure`), as a
  repeated `_method` or `_auth` already was; it was ignored, and the form fields taken as the parameters.

### Operator tool: tokens left in legacy collector records (security)

- **`node bin/cmc-scrub-credentials.js --legacy-collector`** (`--dry-run` first): removes the access tokens
  a client library wrote, before 2026-05-27, in plain events: `response/collector-v1` and
  `invite/collector-v1` (requester's account), `request/collector-client-v1` (the other party's account).
  Each holds an API endpoint with its token in `content.apiEndpoint`; the token goes, the rest of the URL
  (scheme, host, port, path) stays. In `request/collector-client-v1` also removed: `content.accessInfo.token`
  (a stored `access-info` answer, which holds the token) and the user part of any URL in `accessInfo` and
  `deactivatedDetail`. Any other field stays as it is; those that still hold a credential are counted.
- Trashed records, deleted records whose content the deletion mode kept, and **version rows** are rewritten
  too, on PostgreSQL and SQLite; `modified` / `modifiedBy` do not change, the event `integrity` is computed
  again when the stored one verified (otherwise it is kept and reported).
- Reported per account, before its first write, and never changed: records per type and state, the accesses
  of this core that the tokens name (`live` ones listed by account and access id, `not live`, `elsewhere`),
  and the accesses whose `clientData` holds a copy of a `request/collector-client-v1` event. Tokens are never
  printed. An error or a signal stops the run between two rows, prints the totals and the account reached,
  and exits non-zero; of an error only its name, code, account and row id are printed (its message may quote
  the stored row).
- **`--report <file>`** (with `--legacy-collector`, dry run or rewrite): the same as JSON Lines, one entry per
  token and place (account, record type, event id or access id, current or version row, field, the access
  named and its state, or host and account only when it is elsewhere, copy in `clientData`; layout in the
  header of the tool). A new file only, mode 0600; the entries of an account are on disk before its first
  write. **It holds account identifiers**; never a token nor a full endpoint.
- Not reached: those `clientData` copies (counted only), records on other cores, managed-store events, copies an
  app made in events of other types, and storage residue (PostgreSQL dead tuples and archived WAL, SQLite free
  pages and WAL), backups and dumps. Clients that sync with `modifiedSince` do not see the rewrite and
  keep the copy they have.
- **Operator action** (only if your platform hosted such an app):
  1. on EVERY core, `node bin/cmc-scrub-credentials.js --legacy-collector --dry-run --report <file>`, before the
     first rewrite anywhere; keep the files (after the rewrite the accesses named by the tokens can no longer be
     listed); check with the app's author that no client still reads a token from these records;
  2. on each core, the same without `--dry-run` (another report file);
  3. run the dry run again until it finds 0 to rewrite: a running core may have written meanwhile;
  4. start a **new full backup**: an incremental one does not carry the rewritten rows (`modified` does not
     change), and restoring that chain brings the tokens back;
  5. revoke the live accesses listed that are no longer used.

  On a multi-core joiner add `--config <host-config.yml>`. Without the option the tool handles the CMC records (next
  entry).

### Operator tool: version rows and deleted CMC records (security)

- `node bin/cmc-scrub-credentials.js` (the CMC records, without `--legacy-collector`) now also removes the tokens
  kept in **version rows**, on PostgreSQL and SQLite. A core that ran with `versioning.forceKeepHistory` could hold
  them in the history of an accept, refuse or back-channel record, where the tool only named the record. `modified`
  does not change and the `integrity` of a row is computed again when the stored one verified (otherwise it is kept
  and listed). The version rows of a record still mid-flight wait for it: that record is counted as skipped.
- Deleted records whose content the deletion mode kept are rewritten the same way (the tool did not see them).
- Output: the lines `version rows scrubbed <n>` and `deleted records scrubbed <n>` when there are any (with
  `--dry-run`, those it would). `NOT CLEANED` now lists only the live records with a version row that cannot be
  rewritten (one of another type). Other lines are unchanged.
- **Operator action** (only if a core ran before 2.0.0-rc.24 with `versioning.forceKeepHistory`, or with a deletion mode that keeps content): run it once on
  each core, `--dry-run` first, then start a new full backup (an incremental one does not carry the rewritten rows).

### Account emails: one change of the primary email at a time

- Making an address primary in two ways at the same moment (the verification link or code of an account with no
  primary email, `emails.setPrimary`, `account.update { email }`) could leave two primary entries in
  `account.get`'s `emails`; `emails.remove` could remove, and release on the platform, the address being made
  primary; and removing an address while its link or code was used could leave it reserved by the account with no
  entry, so that nobody else could register it. These changes of one account now run one after the other.
- **`PUT /account`** (`account.update`) with `email`, `emails.setPrimary` or `emails.remove` (and, on an account whose
  emails record is being created, `emails.add` or `emails.resend`) that waits more than 10 seconds for another one,
  or whose turn ends before it writes, is refused with `429 too-many-requests` and `Retry-After: 5`. The operations
  of one `emails` object are applied in order: those before the refused one stay applied (an `add` and its mail).
- `POST /account/verify-email` never answers it: an address whose removal comes first answers the same
  `401 invalid-access-token` as any link or code that is not valid (as does one that could not get its turn: the link
  can be opened again; a code is spent, so use the link of the same mail or ask for a new one), and an address proved but not made primary answers `200` without `primary`, as before.

### Registration: the invitation token of a failed account creation is given back

- When the account could not be written after its invitation token was checked (a storage failure, or an email
  taken by another account in between), a registration or a `delegations.createAccount` was refused but the token
  stayed consumed. It is usable again.

### Fix (CMC): accounts and platforms whose name holds `--`

- An account whose user name holds a double hyphen (`ab--cd`), and a platform whose host does (a punycode
  host, `xn--...`), could not accept or receive a consent: the relationship slug `<username>--<host slug>`
  refused the name. The slug now writes a run of two or more hyphens of a name with one more hyphen
  (`ab--cd` on `pryv.me`: `ab---cd--pryv-me`); the separator is the only run of exactly two. Every slug and
  stream id that exists is unchanged, and nothing is migrated.
- Both platforms of such a relationship must run this release: against an older core the handshake still
  fails (on the older side), and a grant minted by the newer accepter stays without its back-channel until
  then (revoke it, or accept again once the other platform is upgraded).
- Clients: use `counterpartySlug` / `parseCounterpartySlug` of `@pryv/cmc` (the release that follows 3.26.0);
  never split a slug on `--`.

### New (CMC): `cmc.allowedPeerHosts`, a closed list of counterparty platforms

- `cmc.allowedPeerHosts` (default `null`: no restriction; checked at boot). Set to a list of identity hosts
  (the host of `user@host`, with its port if any; `[]` for this platform only), consent, chat and system
  exchanges are limited to this platform and those hosts, in both directions and before anything is read
  from another host: an invite of another host cannot be accepted or refused, an accept coming from one is
  refused, nothing is delivered to or taken from one. The trigger fails with `cmc-peer-host-not-allowed`
  (detail `{ host, stage }`); what a peer writes in `:_cmc:`, or an access it creates or changes through its
  grant, gets `403` with that id, and so does what an access it made through its grant, before the list
  included, writes in `:_cmc:`. Not retried. An OAuth consent offer on such a host is answered `invalid_scope`.
- A relationship that exists with a host outside the list is kept: it stays readable, either side can revoke
  it (the notice is delivered and enforced), and the access the counterparty holds, with those it made
  through it, keeps its data permissions until revoked. The revoke such a counterparty sends is taken on
  `:_cmc:inbox` without its text (no reason, protocol fields only) and ends the relationship, every access of it
  that counterparty holds, whatever accept or date it names; never the relationship of another counterparty whose
  name only shares its slug (both recorded since the identity check). An `accesses.update` by the owner still changes what the
  counterparty may read; it is not told. `node bin/admin.js cmc audit-peers` lists these relationships.
- The first contact of a handshake may reach a host under an allowed domain (`<label>.<allowed host>`, or
  `<label>.<domain>` for a listed `x.<domain>` whose domain has two labels or more: a listed `x.co.uk` opens
  `<label>.co.uk`) before the identity it claims is refused: an invite is read there, or a refusal delivered.
  A pin in `cmc.trustedPeers` does not allow its host.

### Hardening: no token writes in the plugin-internal consent streams (behaviour change)

- An event can no longer be created in, or moved into, `:_cmc:_internal` (the retry queue, the member ledger,
  the responses of an invite) with a personal token: 403 `cmc-protected-event-write`, as an app or shared token
  already got. An invite's own access still writes its responses. Such a record was never acted on (the retry
  queue retires what the server did not write, and an update cannot mark a record as pending); it is now
  refused where it was stored.
  A restore is not affected: `bin/backup.js --restore` writes the storage directly, and `@pryv/account-backup`
  never exports these streams (no API read reaches them).

### New (operators): `node bin/admin.js cmc audit-peers`

- Lists, for the accounts of this core, the consent relationships whose counterparty does not verify against
  the host it names (the check new handshakes go through; relationships recorded before that check existed
  were never re-verified) and those whose host is outside `cmc.allowedPeerHosts`. Read-only: nothing is
  changed, no token is read or printed; the only calls made are service-information reads of the peers'
  platforms (same limits as for a handshake, none toward a host the list excludes; `--offline` makes none).
  A relationship recorded before the check without any endpoint (`unpaired`) was never verified and cannot be:
  listed apart, for review, and not counted as a finding.
  Exit 0: nothing found; 3: findings; 4: incomplete (a platform could not be reached). Run it on each core.
  The run is recorded in the platform trail (`admin.cli.cmc.peersAudited`: counts, and the account id with `--username`).

### Account auto-deletion reset and erasure ledger: the account transfer parts

With the account transfer (below), the administrator reset of 2.0.0-rc.90 also handles a transfer:

- A transfer claim window not claimed yet is cancelled as a use of the account would (inactivity
  schedules; the transfer stays armed unless the setting is removed), the beneficiary is told. A
  pending claim invite is withdrawn first (on this core; the claimant's core is told best effort, an
  unreachable one does not block the call). If this core could not remove it (a storage error), the
  call answers `503 api-unavailable`, nothing changed, and can be repeated. Once the claimant
  controls the account the transfer is done: completed, answered `409 auto-deletion-transfer-claimed`,
  and recorded in the account's own trail.
- The answer gains `transferCancelled`; the trail row records the transfer status before the call.
- The sweep also reads the transfer record again before a claim window opens, ends or is cancelled:
  a claim made meanwhile stops that account's pass.
- The erasure ledger takes the `trigger` value `transfer-fallback` (the fallback deletion at the end
  of a claim window). Nothing is written for an account transfer (it erases no account).

### Account transfer to a beneficiary

- **Account transfer to a beneficiary (`account.setAutoDeletion` with `action: 'transfer'`).** Instead
  of being deleted at its date or after its period without use, an account can be handed over to a
  beneficiary, who then becomes its controller (account delegation). The setting takes `transfer: {
  email, name?, dateOfBirth?, notifyBeneficiary: 'atSetup' | 'atTrigger', fallback: 'delete' |
  'keep' }` with `mode: 'date'` or `'inactivity'`; `fallback: 'delete'` is offered only where the
  holder may delete the account themselves. Setting or changing a transfer (beneficiary, fallback,
  notice, name or date of birth) needs the account password, like arming a schedule; moving from
  `transfer` to `delete` counts as bringing the deletion nearer. Name and date of birth are optional,
  stored encrypted in their own account field (never answered by the API: the setting shows
  `identityGiven: true`), kept for the same beneficiary, and erased with every version when the
  beneficiary changes, the action changes, the transfer completes, lapses or is declined, and with
  the account. `getAutoDeletion` adds `transfer` (the state of the current or last transfer:
  `status` `named | open | claimed | completed | declined | cancelled | lapsed | fallback-delete`,
  `email`, `openedAt`, `endsAt`, `claimedBy`, `failedClaims`, `ownerNotifiedAt`, `closedAt`,
  `closedReason`) and
  `claimWindowDays`. With `notifyBeneficiary: 'atSetup'` the beneficiary is mailed at once, with a
  decline link. When the schedule is due the account is not erased: a claim window opens
  (`account.autoDeletion.transfer.claimWindowDays`, default 90), the beneficiary is mailed a claim
  link (again 30 and 60 days later, the same link) and the holder is told. Use of the account before
  a claim cancels the transfer in `inactivity` mode (the clock restarts), up to the moment the
  fallback would apply; the holder can change or cancel it in the account app at any time (a new
  date or period not yet due closes an open window). At the window end without a claim the holder's
  `fallback` applies: `keep` lapses the transfer and leaves the setting at `never` (or the
  platform's preset, with its full schedule, where opting out is not allowed); `delete` erases the
  account as a direct deletion would (deletion guards, self-deletion, `maxDeletionsPerPass`).
  `transfer` appears in `actions` and `features.autoDeletion.actions` where account delegation is
  on, mail can be sent with the claim mail switched on (`atSetup` also needs the beneficiary-named
  mail), and `service.account` is set (the claim and decline pages are pages of the
  account app). The feature is now advertised when `transfer` alone is offered.
- **New public methods `account.transferClaim` (`POST /{username}/account/auto-deletion/transfer-claim`,
  `{ appId, token, claimant }`) and `account.transferDecline` (`POST
  /{username}/account/auto-deletion/transfer-decline`, `{ appId, token }`).** The token of the mailed
  link is the credential (trusted apps only, never inside a batch call). A claim binds the transfer to
  the first account that claims it (`claimant`, on any core of the platform), sends that account a
  delegation invite on the holder's behalf and answers `{ transfer: { status: 'invited', username }
  }`; the claimant accepts it with `delegations.acceptAttach` on its own core, and the next claim
  (or the sweep) completes the transfer: `{ status: 'completed' }`, the holder's setting cleared, the
  identity erased, both parties mailed. A repeat by the same account answers the same; an invite that
  lapsed inside the window is issued again; a claimant that already controls the account completes it
  at once. Refusals: `auto-deletion-transfer-invalid-link` (unknown, replaced or closed: one answer),
  `auto-deletion-transfer-expired` (window ended), `auto-deletion-transfer-claimed` (another account
  claimed it). A valid link always proceeds; wrong ones are counted for the holder
  (`transfer.failedClaims`) and refuse nothing else. Failed links also count on the caller's
  address budget of failed secrets (`auth.passwordAttempts.perIp`, `too-many-attempts`). A decline
  before the deadline turns the setting into the holder's fallback (`delete` on the same schedule, or
  `never`); during the window, a claim made meanwhile included (its invite is withdrawn), it applies
  the fallback at once (`keep`) or at the next pass (`delete`). A claimant who refuses the delegation
  invite declines the same way; a decline after the claimant accepted is refused
  (`auto-deletion-transfer-claimed`) and the transfer completes. A use of the account by its holder
  (inactivity) also cancels a claim not accepted yet. The setting rejects an invalid transfer with `auto-deletion-transfer-invalid`
  (`data.param`).
- **Six new mails:** `account-transfer-named`, `-claim`, `-started`, `-cancelled`, `-lapsed`,
  `-completed` (en, fr), switches `services.email.sendAccountTransfer{Named,Claim,Started,
  Cancelled,Lapsed,Completed}` and template keys `accountTransfer…Template` (variables in
  `default-config.yml`). The confirmation and reminder mails say "transferred to" for a transfer
  (new variables `ACTION_TRANSFER`, `BENEFICIARY`, `FALLBACK_DELETE`, `FALLBACK_KEEP`, ...).
  **Existing platforms:** the seeder fills an empty template store only: add the six templates (and
  the updated `account-deletion-scheduled` and `account-deletion-reminder`) with `bin/mail.js
  templates set`.
- **With the held-address rule of 2.0.0-rc.72** (no notice to an address another account holds): the
  owner of a transfer whose stored address another account holds is not marked told of its start (it
  is tried again at each pass); mails to a transfer beneficiary are unchanged.
- **A transfer that ended cannot be completed by accepting its old invite.** The owner's core
  accepts a delegation invite sent for a transfer only while that transfer is still claimed by the
  invited account, checked before the control access is created and again once the relationship is
  active; otherwise the accept is refused (`410`) and the invite withdrawn: it leaves the owner's
  delegate list, and the claimant's core drops it from the claimant's list. This covers a transfer
  cancelled (the owner using the account again or changing the setting, an administrator's reset),
  declined or lapsed while the claimant's invite could not be withdrawn. An accept interrupted
  before it completed is checked the same way when it is repeated. Ordinary delegation invites are
  not affected.
- **Delegation invites sent for an account transfer** are outside both pending-invite limits
  (`delegation.maxPendingInvitesReceived`, `delegation.maxPendingInvitesSent`) and are not counted against them.
  One not answered within its 30 days stays listed for its owner by `listDelegates` and is not deleted with the
  expired invites on the owner's account: the transfer withdraws it itself.

## 2.0.0-rc.99 - 2026-12-04

### Operator notices for this release

Each point is detailed in its section below (or in CHANGELOG-v2-back).

- **Cross-account messaging (security, behaviour change): the counterparty's identity is checked.** A peer is
  accepted only when the endpoint it uses is the one its host's platform gives that user (the `api` template at
  `https://<host>/reg/service/info`, then `https://reg.<host>/service/info`, carried by that host), or a
  `cmc.trustedPeers` pin. Every stock core passes; a peer platform behind a path prefix, or whose identity host does
  not carry its `api` template, is refused until you pin it in `cmc.trustedPeers` (there is no switch that turns the
  check off). An incoming accept now costs one more `access-info` read. Invites minted by an earlier release that
  could not stamp the requester's identity are refused at accept: issue them again. Relationships recorded before
  this release are not re-verified. Make sure each core can reach the peers' service information over https.
- **Cross-account messaging: one counterparty per relationship slug; a counterparty edits only its own messages.**
  A new relationship whose counterparty shares the slug of another counterparty of the account is refused
  (`cmc-counterparty-identity-conflict`); pairs that already share one keep working, with a warning in the log. A
  counterparty access that updates, trashes or deletes a chat or system message it did not write gets `403
  cmc-counterparty-not-author`.
- **Group accounts: `memberAttribution`.** Event-type catalogue 1.6.0 is published: groups may turn `pseudonym` on
  (the group owner's choice; the default, `member`, is unchanged). A patient core of 2.0.0-rc.97 or 2.0.0-rc.98
  drops a pseudonym, and an older one refuses it until it loads that catalogue: the message then arrives without
  `sentBy`.
- **Delegation (security, behaviour change): invites and created accounts are bounded.** At most 50 pending
  invites received and 20 sent per account (`delegation.maxPendingInvitesReceived` / `...Sent`, `429
  delegation-too-many-pending-invites`); invites expire after 30 days, also those made by earlier releases; an account
  that already holds 1000 pending invites is refused new ones until enough have expired. `refuseAttach` acts on
  pending invites only. `delegations.createAccount` follows the registration policy: on a platform that needs an
  invitation token to register, it needs one too (`invitationToken`), unless
  `delegation.accountCreation.followRegistrationPolicy: false`; it is refused while the platform setup is pending; at
  most 20 created accounts a day per account. Hand invitation tokens to the integrations that create controlled
  accounts, or set the opt-out, before upgrading a closed-registration platform. A malformed `delegation.*` limit
  refuses the start.
- **Controlled accounts and e-mail proof (security, behaviour change).** On a platform with
  `account.emailVerification.requireAtRegistration`, `delegations.createAccount` takes the address as the account's
  e-mail only with `emailProof`; otherwise the address is pending and reserves nothing, and the account has no e-mail
  (so no password reset mail) until its holder opens the mailed link or enters its code: the first proved address of
  an account without e-mail becomes its e-mail. The rule holds once every core runs this release.
- **E-mail verification code.** The verification mail now carries a code `XXXX-XXXX` next to the link
  (`VERIFY_CODE`). Stored templates are not changed by an upgrade: set the bundled `verify-email` and `welcome-email`
  templates again (`node bin/mail.js templates set <type> <lang> html --file
  components/mail/templates/<type>/<lang>/html.pug`, `en` and `fr`), or add an `if VERIFY_CODE` block to yours; with
  `microservice` or `mandrill` delivery, add `VERIFY_CODE` to the templates held there. Rate-limit
  `/account/verify-email` at the edge.
- **Mail language (security).** An account language that is not a language tag (`en`, `pt-BR`) is replaced by
  `services.email.defaultLang` (else `en`) in every mail; with `services.email.method: microservice` it was a segment
  of the URL the mail is posted to.
- **Multi-core: token introspection on a non-leader core** answers from the core's own copy of the platform database
  while it is fresh (`storages.engines.rqlite.localReadFreshnessMs`, 1000 ms; `0` restores the previous behaviour). An
  operator's client revoke or suspend made on another core reaches it after the replication delay. With an external
  `rqlited`, its user needs the `status` permission; behind a load balancer over several nodes, set `0`.
- **Platform configuration: restarts, history, validation.** New permission `config:security` (owner only, platform
  scope). New routes `POST /system/admin/core/restart-workers` (`cores:write`, a recent second factor; refused by the
  `cores` lockdown) and `GET` for its state: a core replaces its workers one at a time without stopping; each old
  worker has 10 seconds to finish, during which a webhook can be sent twice. `GET
  /system/admin/platform-config/history`, `bin/platform-config.js history | revert | files-report`, `validateOnly` on
  `PUT`. A value the boot checks of its area refuse is now refused at write (`400 platform-config-cross-check`).
  Fingerprints of the platform-wide secrets, only for strong ones, are shown to `config:security` holders only.
- **Configuration check:** with Let's Encrypt on, `letsEncrypt.atRestKey` is held to the rule of the other required
  secrets: a published development value, or in production a value shorter than 16 characters, refuses the start.
  Run `node bin/check-config.js` with this release before restarting.
- **Platform trail: retention, export and removal by hand.** `audit.platformTrail.retentionDays` (per core, YAML only,
  `null` by default: nothing is removed automatically) removes records older than that many days once a day, after
  recording the removal. Export first what you must keep elsewhere: `node bin/admin.js audit export --out <file>` (run
  as the server's OS user). `audit.platformTrail.pruneOnlyExported: true` removes only what recorded exports cover.
  `node bin/admin.js audit prune --before <when>` removes by hand under the same rules, records older than 30 days
  also where no retention is set: restrict shell access as the server's user, and watch for
  `admin.platformTrail.pruned` records with `trigger: 'cli'`.
- **Backups: DNS records.** A whole-core `bin/backup.js` now carries the runtime DNS records, the bare domain's `@`
  row included, and the restore writes the ones the store lacks. Backups taken by earlier releases hold none: keep a
  `node bin/dns-records.js export <file>` next to them, or take a new whole-core backup once this release runs.
- **Portal:** the default portal entry serves the published platform portal 0.6.0 (cores to restart, configuration
  history and revert, files report; finds a core through `/hostings`).
- No storage migration and no dependency change. Pull the new image, or check out the tag on a native install.

### Security: a CMC counterparty is verified against the host it names

- In the consent handshake a peer names itself (`user@host`): in the offer the accepter reads through
  the invite link, and in the accept (`from`) the requester receives. That name was taken as written, so
  any server could present itself as an account of another host, in both directions, and could then
  receive data meant for that account or have a relationship recorded in its name.
- The identity is now taken only when the endpoint the traffic uses (the invite link, the granted
  `apiEndpoint`, the back-channel endpoint) is the one the named host's platform gives that user: this
  platform's own `service.api` for its own accounts; for another host, the `api` template it publishes at
  `https://<host>/reg/service/info` (then `https://reg.<host>/service/info`), which must sit on that host
  (or `{username}.<host>`); or a `cmc.trustedPeers` pin. Nothing is provisioned, minted or delivered
  before. A core is still trusted about its own users; it can no longer speak for another host's.
- An offer is valid only in the offer stream of its own invite link (where the requester's core mints
  it): an event of the offer's type written anywhere else and read through a shared access is refused.
- The identity fields of an offer (`requesterUsername`, `requesterHost`, `requesterUserId`) are always
  stamped by the requester's core; a request is refused when this core cannot read its own account's
  identity, instead of being minted without it.
- An app or shared access can no longer create or update an access with a permission under
  `:_cmc:_internal` (the invite links' offer and response streams), whatever its own `*` permission. No
  token, a personal one included, can create an event in an offer stream or move one in or out of it
  (`403`, `cmc-protected-event-write`): the plugin writes the offer itself.
- An endpoint with a query or a fragment is not taken as a counterparty's endpoint (`invalid-claim`).
- Endpoint equality names the account, not the token. Before an incoming accept records, heals or re-pairs
  a relationship, the requester's core reads `access-info` with the granted token and requires the grant
  to be the one the accepter's core minted for this account: `clientData.cmc.role` (`counterparty`, or
  `member` for a membership), `clientData.cmc.counterparty` exactly the identity this account stamped on its
  own offer (username and host compared, case aside; every 2.0 release stamps the offer's
  `requesterHost` there), `clientData.cmc.scopeStreamId` the invite's scope when the grant names one, and
  the account it opens the named accepter. Otherwise `cmc-incoming-accept-grant-mismatch` (permanent;
  nothing recorded, an existing pairing untouched); `cmc-incoming-accept-grant-unreadable` while the check
  cannot be made (5xx, 404, 408, 429, network; retried). An invite minted by an earlier release that could
  not stamp its own identity on the offer yields a grant named after the link's host and is refused: issue
  it again. This closes a holder of an invite link recording a relationship in another
  account's name on a grant that account gave the holder (or re-pairing one onto it), and the dead
  relationships of a token that opens nothing.
- New ids: `cmc-counterparty-unverified` (accept trigger, incoming accept; permanent; detail `{ claimed,
  endpoint (no token), cause }`, cause `invalid-claim`, `service-info-invalid`, `host-not-anchored`,
  `endpoint-mismatch`, `destination-refused` or `no-verifier`), `cmc-counterparty-verification-unavailable`
  (the named host's service information could not be read; retried), `cmc-capability-offer-not-minted`
  (accept trigger; permanent), `cmc-back-channel-endpoint-mismatch` (incoming back-channel; permanent),
  `cmc-mint-identity-unavailable` (API error on `events.create` of a request with a link),
  `cmc-protected-stream-grant` (403 on `accesses.create` / `accesses.update`),
  `cmc-incoming-accept-grant-mismatch` (incoming accept; permanent; detail `{ cause }`: `role`,
  `not-for-this-account`, `other-scope`, `other-account`, `token-invalid`, `invalid-endpoint`,
  `destination-refused`, `no-confirmer`) and `cmc-incoming-accept-grant-unreadable` (retried).

### Behaviour change (CMC): handshakes the identity check refuses, and `cmc.trustedPeers`

- **Refused now:** an accept whose offer names an account the invite link does not belong to; an
  incoming accept whose granted endpoint is not the named account's, or whose granted access was not
  minted for this account (one more `access-info` read per incoming accept); a back-channel on another endpoint
  than the relationship's; a peer platform whose identity host does not carry its `api` template, or
  whose service information is at neither well-known URL (a reverse proxy with a path prefix, an identity
  host unrelated to the `api` host), or cannot be reached from this core. Peers of earlier releases keep
  working when their service information answers at one of the two URLs (every stock core does).
- **`cmc.trustedPeers`** (default `[]`, checked at boot): `[{ host, api }]`, `host` as the peer names
  itself, `api` its URL template with `{username}` once (https, http only with
  `cluster.allowInsecurePeerUrl`). A pin replaces the lookup for that host; the endpoint must still be the
  pin's. It is the only way to admit a non-standard platform: there is no switch that turns the check off.
- **Replacement:** a newer accept of the same account ends an older grant of the same relationship only
  when both name the same endpoint; a grant recorded without any endpoint (never paired, made before this
  release) is left in place, and lingers until revoked.
- **Relationships recorded before this release are not re-verified.** The verified endpoint is stamped on
  new grants and back-channels (`clientData.cmc.counterparty.verifiedEndpoint`, server-owned); an older
  grant is verified when its back-channel arrives.

### Security: one counterparty per relationship slug (behaviour change)

- A CMC counterparty is named in stream ids by its slug, `<username>--<host slug>`, which drops a port and
  maps every `.` of the host to `-`: `bob@clinic.example.com`, `bob@clinic-example.com` and
  `bob@clinic.example.com:8443` share one. An account related to two such counterparties gave both the same
  per-peer chat and collector streams and the same relationship key. Now a new relationship is refused when
  its counterparty's slug is the one of another counterparty of the account: one with a live relationship
  (any scope), or the one the per-peer streams of that scope belong to. The accept trigger (accepter side) or
  the incoming accept (requester side) fails with `cmc-counterparty-identity-conflict`
  (`failure.detail.cause`: `live-relationship`, `anchor-stream`, `relationship-record`, `own-identity`);
  nothing is created, minted or delivered, and it is not retried. `cmc-counterparty-conflict-check-failed`
  (retried) is the same check when the account's accesses, streams or relationship records could not be read.
- Identities are compared exactly: user name (lower case) and host (lower case, one trailing dot removed, port
  kept), and only among counterparties of the same slug: `bob@clinic.example.com.` (trailing dot) has another
  slug than `bob@clinic.example.com`, hence other streams, and never counts as the same counterparty for
  them. The same account reached on the same endpoint under another host spelling of the same slug is not a
  conflict. Accepting again with the same counterparty, after a revoke included, works as before.
- The per-peer streams `…:chats:<slug>` and `…:collectors:<slug>` now carry
  `clientData.cmc.counterparty: { username, host }`, written when they are created or next used. Stream
  ids are unchanged and nothing is migrated. Two counterparties that already shared a slug on an account
  before this release keep their relationships; the core logs a warning naming the accesses.
- To relate to the refused counterparty, end every relationship with the other one; for `anchor-stream` /
  `relationship-record`, also delete the per-peer streams of that scope (`streams.delete`, allowed once no
  relationship uses them).
- Accepter side: when a per-peer stream of a new relationship cannot be created or read back, the accept now
  fails with the retried `cmc-counterparty-conflict-check-failed` and no grant is minted (before, the failure was
  logged and the grant minted anyway).

### Security: a counterparty changes only the messages it wrote (behaviour change)

- A CMC counterparty access (the peer's token on this account: the back-channel of a relationship, or the
  consent grant used by the requester's core to deliver) may update, trash, delete, or add or delete attachments of
  a chat or system message (`message/chat-cmc`, `notification/alert-cmc`, `notification/ack-cmc`, the scope request
  and update) or of any event on a `chats` / `collectors` stream, only when it created that event (its `createdBy`
  names that access, any serial or caller id). Any other such target answers `403 forbidden` with
  `error.data.id: 'cmc-counterparty-not-author'` and nothing changes. Before, the patient's core could edit or trash
  a group member's reply on the group's copy of the conversation, and such an edit re-stamped its `content.from` as
  the patient. A peer still edits and trashes the messages it delivered (no core uses this today: deliveries are
  creates only). Access permission levels are unchanged. Data events written through a consent grant are not
  concerned.

### Group accounts: what a member's chat reply discloses to the patient (`memberAttribution`)

- New methods `account.getGroupSettings` and `account.setGroupSettings` (`GET` / `PUT /<username>/account/group-settings`,
  body `{ memberAttribution }`, answer `{ groupSettings: { memberAttribution } }`). Personal token only: the account
  owner's, or a delegate administrator's; a membership, an app or a shared access is refused `403 forbidden`. Another
  value: `400 invalid-parameters-format`. Both methods are audited, and every change is kept as a version of the
  setting.
- `memberAttribution` decides the `sentBy` a member's reply carries to the patient: `member` (default, unchanged
  behaviour, also for every group that never set it): `{ username, host }`; `pseudonym`: `{ pseudonym }` only, a
  stable id of the member within the group (`mp_` and 22 base64url characters, the same across the group's patients,
  unrelated between groups, never an account); `none`: no `sentBy`. The group's own copy always keeps the member's
  account, with `sentBy.disclosure` (`pseudonym` or `none`) and `sentBy.pseudonym` in the two new modes, so the group
  maps a pseudonym back with a query on its chat streams. The mode is applied when the member writes; delivery and
  its retries follow what the message recorded, so a change of setting applies to new messages only. A setting or
  key that cannot be read refuses the member's write (`500 unexpected-error`) rather than disclosing more, and a
  stored setting this release does not know reads as `none`.
- A counterparty access (the patient's back-channel, which holds `contribute` on the group's chat stream for that
  patient) reads a chat's `sentBy` only in the shape the group forwards: `events.get`, `events.getOne` (history
  included) and the `events.create` / `update` / `delete` / `deleteAttachment` responses. Other readers are
  unchanged.
- Receiving core: a delivered `sentBy: { pseudonym }` is kept when well formed, and dropped (never refused) when it
  has another key, when the receiving account is a group (a `member` access, or the group's key or member ledger
  once its memberships ended), or when the event-type catalogue in force does not accept it. Readers must not
  assume `sentBy.username`. A patient core of rc.97 or rc.98 drops a `{ pseudonym }` (the message arrives without
  `sentBy`). An older core validates it against the event-type catalogue it loaded and refuses it (`400`) when that
  one is older than 1.6.0; the group's core then sends the message once more without `sentBy`, so it arrives
  unattributed. Catalogue 1.6.0 is published.
- A group account restored from a backup or re-created gets a new pseudonym key (new pseudonyms for its members).
- The setting covers chat only: a member who opens a patient's data still gets a `member-child` access that names
  the member on the patient's core.
- Event types: `message/chat-cmc` `sentBy` gains `pseudonym` and `disclosure`, and requires either `username` and
  `host` or `pseudonym`; `username` and `host` go together, `disclosure` needs both, and `disclosure: 'pseudonym'`
  needs `pseudonym` (catalogue 1.6.0, additive: every content valid before stays valid). The bundled copies carry
  it, and catalogue 1.6.0 is published; a core still running on a downloaded 1.5.0 drops a delivered pseudonym.

### OAuth review: a membership's member id is recorded for verified members only

- The member's account id a membership records (`clientData.cmc.membership.memberUserId`, since
  2.0.0-rc.98) is now recorded by the owner's core only for a member of this platform verified on its own
  endpoint (see "a CMC counterparty is verified against the host it names" above): when the account is on
  the owner's core with that id, or the platform places it on another of its cores (an id from another core
  is as good as that core: it holds once every core of the platform runs this release). A member of another
  platform is recorded by name only. A membership whose recorded id is not the reviewer's while its verified
  name resolves to the reviewer counts as the reviewer's (`member-of-owner`).
- A membership is what the owner's side recorded of the offer it accepted, and that offer is now checked:
  it must sit in the offer stream of its own invite link and be served from the named member's own
  endpoint, so an owner can no longer record a reviewer of this platform who never asked to join (the limit
  2.0.0-rc.98 stated). Memberships recorded before this release are not re-verified. `suspend`, another
  reviewer and the admin key stay open; every refusal is in the platform trail.

### Security, behaviour change: pending delegation invites are bounded, expire, and no longer hide active relationships

- An account that received more than 1000 delegation invites (any account can send them) lost its older
  relationships from `delegations.getToken`, `acceptAttach`, `refuseAttach`, `listControlled` and from the checks
  made when it is deleted. Relationships are now read by status and by relationship id: an active one is always
  found, whatever the number of pending invites.
- **New limit:** an account holds at most 50 pending invites received (`delegation.maxPendingInvitesReceived`) and
  20 sent (`delegation.maxPendingInvitesSent`). `POST /<username>/delegations/attach-request` answers
  `429 delegation-too-many-pending-invites` past either, with `data.side` `received` (the delegate must answer
  some) or `sent` (cancel some; `data.limit` gives the limit). It answered `503 delegation-delivery-failed` for any
  refusal by the delegate's core. Known disclosure: `data.side: 'received'` tells the requesting account that the
  named account is at its limit.
- **Behaviour change:** an account that already holds 1000 or more pending invites (written before this release)
  is refused every new invite with `429 delegation-too-many-pending-invites`, whatever the configured limit, until
  enough of them have expired and been deleted (at most 200 per write, see below).
- **Behaviour change:** an invite not answered within its 30 days is no longer listed by `listControlled` /
  `listDelegates`, no longer blocks a new request to the same delegate (was `409 delegation-already-exists` until
  cancelled), and its accept answers `410 delegation-invite-expired` and deletes it (with its notify access). Expired
  invites are deleted, at most 200 per write, on the requesting account by its next `attach-request`, and on the
  delegate's account by the next invite it receives, accepts or refuses; other calls (`cancelInvite`, the lists)
  delete nothing. Invites made by earlier releases follow the same rule from the day they were made.
- `listControlled` and `listDelegates` answer `truncated: true` when an account holds more relationships of one
  status than one answer carries (20 000); the key is absent otherwise.
- **Behaviour change:** `refuseAttach` (`POST /<username>/delegations/controlled/<controlled>/refuse`) refuses
  pending invites only: on an active or stale relationship it answers `404 delegation-not-found`. It removed the
  delegate's record of an active relationship, leaving the controlled account with an active delegate nobody could
  use.
- Account deletion: the "controlled accounts without email" check holds the deletion (`data.unavailable: true`)
  when the account controls too many accounts to check them.

### Security, behaviour change: `delegations.createAccount` follows the registration policy

- On a platform where registration needs an invitation token, `POST /<username>/delegations/controlled` needs one
  too: new optional parameter `invitationToken`, `400 invitationToken-invalid` without a valid one (it created the
  account before). A stored token is consumed by the creation and given back when the creation fails. While the
  platform setup is pending, the method (and the core-to-core route of the core that creates the account) answers
  `403 forbidden`, as registration does. `delegation.accountCreation.followRegistrationPolicy: false` keeps the
  previous behaviour.
- **New limit:** one account creates at most 20 accounts a day (`delegation.accountCreation.maxPerDay`):
  `429 delegation-too-many-accounts-created` with `Retry-After` and `data: { limit, retryAfterSeconds }` past it.
  A failed creation does not count, except one refused for a wrong invitation token or for an email held by
  another account (both count, which bounds token guessing and address probing through this method).
- **Fixed:** an email already held by another account is answered `409 item-already-exists` with
  `data: { email }`, as registration answers it; it was answered `409 delegation-username-taken`.
- The four `delegation.*` limits accept a positive integer (a decimal string too) or, for the switch, a boolean;
  0 or below means the default; any other value refuses the start (`Invalid delegation configuration`).

### Security, behaviour change: `delegations.createAccount` no longer takes an unproved address where registration requires a proved one

- On a platform with `account.emailVerification.requireAtRegistration: true`, the `email` given to
  `POST /<username>/delegations/controlled` was stored as the new account's email and reserved on the platform with no
  proof: the address's owner could no longer register with it, and the account's mails went to it. Now, on such a
  platform (whatever `delegation.accountCreation.followRegistrationPolicy`):
  - with the new optional parameter `emailProof` (the proof of `POST {register}email-challenge/verify` for that
    address, as a registration sends it), the address is the account's email, proved; a proof that is not valid
    answers `403 forbidden` with `data.emailVerificationRequired: true` and nothing is created;
  - without it, the account is created with no email: the address is recorded as pending (it reserves nothing, as an
    address added with `emails.add`), and a verification link is mailed to it when the verification mail is on
    (`services.email.sendVerifyEmail`, `auth.emailVerificationPageURL`). Until its holder opens the link, no password
    reset mail can be sent for the account.
- The answer gains `emailStatus` (`proved`, `asserted` when the platform asks no proof, `pending`; absent when no
  `email` was given) and, with `pending`, `emailVerificationSent`. `false` when the verification mail is off or
  not configured on the core that created the account, a budget is used, a creation mailed the same address
  within `account.emailVerification.resendCooldownMs`, or the mail could not be delivered: send it later with
  `account.update { emails: { resend: [address] } }` and a token of the account.
- The proof is consumed and the mail sent only once the creation is complete: a creation that fails mails
  nobody and leaves the proof usable for a retry.
- `email`, `emailProof` and `language` are refused with `400 invalid-parameters-format` unless they are strings
  within the bounds registration applies (`email` 300 characters, `language` 1 to 5, and a language tag such as
  `en` or `pt-BR`); also on the core-to-core route.
- Platforms that do not require a proved address at registration are unchanged (`emailStatus: "asserted"`).
- Multi-core: the rule is applied by the core that creates the account; during an upgrade, a core of an earlier
  release still stores the address as before.
- `POST /<username>/account/request-password-reset` for an account with no email answers as when the mail is sent,
  and attempts no mail.

### Behaviour change: the first proved address of an account without email becomes its email

- `POST /<username>/account/verify-email`: when the account has no primary email, the address the link proves becomes
  it (no `emails.setPrimary` call needed); the answer then carries `primary: true`. Accounts that have a primary email
  are unchanged.
- Account deletion: a controlled account whose only address is still pending verification counts as having no email
  (`controlledAccountsWithoutEmail`), since no password reset can be sent to it; `hasEmail` of
  `delegations/controlled-side/status` follows the same rule.

### Email verification: a short code next to the link

- The verification mail of an account address (the welcome mail of an unproved founding address, an added address,
  a resend, an address given to `delegations.createAccount` that awaits proof) now also carries a short code,
  `XXXX-XXXX` (8 characters, no `0/O/1/I`), in the new mail variable **`VERIFY_CODE`**.
  `POST /<username>/account/verify-email` accepts it as `{ appId, code }`, optionally with `email` to name the
  address; a value of 16 characters or less sent in `token` is read as a code, so a client that posts what the
  person pasted keeps working. Case, spaces and dashes are ignored. The link and its token are unchanged. Exactly
  one of `token` and `code`: neither or both answers `400 invalid-parameters-format`.
- A code works once, expires with the link (`account.emailVerification.tokenMaxAgeMs`), and dies after
  `account.emailVerification.codeMaxAttempts` wrong tries (5). After `codeFailuresPerDay` wrong tries (10) on one
  address of an account within a day, codes for it are refused and new mails carry the link only until the day has
  passed. Every refusal answers `401 invalid-access-token` (`The verification code is invalid or expired.`), with no
  detail. A verification by code or by link ends both. An address verified by code reads
  `verificationMethod: "email-code"`. Without `email`, a wrong value costs one try on every address of the account
  awaiting proof: clients that know the address should send it. A code exists only in a mail that went out: none
  is minted when the verification mail is off, and one whose mail is not sent (throttled, budget, failure) dies.
  A code presented while a wrong try on it is being counted is refused once: retry.
- **Operators:** stored mail templates are not changed by an upgrade. To print the code, set the bundled
  `verify-email` and `welcome-email` templates again (`node bin/mail.js templates set <type> <lang> html --file
  components/mail/templates/<type>/<lang>/html.pug`, for `en` and `fr`), or add an `if VERIFY_CODE` block to your
  own. A template without it keeps printing the long token, which still verifies. With `microservice` or
  `mandrill` delivery, add `VERIFY_CODE` to the templates held there. The endpoint takes no access token: anyone
  who knows a username can spend an address's code budget for the day (the link is not affected); rate-limit
  `/account/verify-email` at the edge.

### Security: the language of a mail cannot change the mail-service URL

- With `services.email.method: microservice`, the account's language is a path segment of the URL the mail is
  posted to (`<url>/<template>/<language>`), and the language of an account created by a delegate was not
  validated: a crafted value could post the mail (service key, recipient, link or reset token) to another path of
  the mail service. A language that is not a language tag (`en`, `pt-BR`) is now replaced by
  `services.email.defaultLang` (else `en`) for every mail and delivery method.

### Multi-core: token introspection no longer waits on the platform leader

- On a core whose platform database node is not the leader (a non-voter, or a voter in another region),
  `POST /oauth2/introspect` read the caller's client record, the token index, the client revocation and the
  token's client record from the leader: one network round trip each, on every call. These reads are now
  answered by the core's own copy of the platform database once that copy was seen in sync with the
  leader, and while it hears from the leader within `storages.engines.rqlite.localReadFreshnessMs` (1000 ms by
  default); by the leader otherwise. An active token then costs no leader round trip for a `client_secret`
  caller; a token the core does not find locally is still confirmed by the leader (one round trip).
- What a resource server sees: a token revoked at `/oauth2/revoke`, a deleted or expired session and a
  withdrawn consent read `active: false` at once, as before (the token's core checks its own data). An
  operator's `revoke` or `suspend` of a client, made on another core, is seen after the replication delay
  (milliseconds in normal operation) instead of immediately. A copy that lost contact with the leader for
  longer than `localReadFreshnessMs` is not used, and after a read or write of a core process got no answer,
  or after 5 s without any answered platform exchange, that process uses the copy again only once it was seen
  in sync (it applied what it missed). What remains: a platform node down and back within those few
  seconds, between two exchanges of a process, without that process noticing, can answer it from its older
  copy until it has replayed those seconds of writes. `localReadFreshnessMs: 0` restores the previous
  behaviour.
- With an external `rqlited` (`storages.engines.rqlite.external`): its user also needs the `status` permission for
  these local reads (otherwise they go to the leader, with one warning in the log); behind a load balancer over
  several nodes, set `localReadFreshnessMs: 0`.
- With `oauth.perUserIssuer`, the lookup that tells whether an account's host is served by this core (on every
  OAuth endpoint) uses the routing cache (`cluster.userCoreCache`), like the routing of API requests, instead
  of a platform read per request; a name the cache does not find is still confirmed by a platform read, so a
  just-registered account gets its issuer at once. An account moved to another core keeps its issuer on its
  former core for up to `positiveTtlMs` (30 s by default), where no consent or token can be issued for it.

### Platform configuration: restarts from the API, history, validation, files report

Operators: the groundwork for configuring the platform without editing each core's files.

- **The master process loads the platform store's values** right after it reaches the store (before,
  only the workers did). What it reads before that (how to reach the store, the core's identity) stays
  in the files. A key it reads itself will be marked `appliesAt: host-restart` (none in this release).
- **`restartPending` and `hostRestartPending`** in `GET /system/admin/platform-config`: the cores to
  restart after a change of a key read at boot, by their workers (`appliesAt: restart`, today
  `service.eventTypes`) or on their host. A core records the revision its workers started on;
  `coresBehind` keeps its meaning (cores that did not load the current revision).
- **`POST /system/admin/core/restart-workers`** (`cores:write` at scope platform, a recent second
  factor, refused by the lockdown of `cores`): the core's master replaces its API and HFS workers one at
  a time, each once its replacement listens; the core keeps answering. Answered at once (409
  `core-restart-running` while a run goes on, 503 `core-restart-unavailable` without a master);
  `GET /system/admin/core/restart-workers` (`cores:read`) gives the state (`running`, `done`, `failed`
  with the reason; once a run started the state is never `idle` again on that master, and every state
  carries `masterStartedAt`: `idle` with a `masterStartedAt` later than the start means the service
  restarted since). A planned replacement is not counted as a crash by the restart back-off. Each old
  worker gets 10 seconds to finish its requests; during that window a webhook can go out twice (see
  INSTALL.md). A service stop during a run ends every worker, the ones finishing
  their requests included. A master that does not answer within 3 s: 503 `core-restart-unavailable`
  with "did not answer: read the state" (the run may still start).
- **History and revert:** `GET /system/admin/platform-config/history` (`config:read`) lists the last
  100 changes, newest first: `{ rev, at, updatedBy, changes: [{ key, before, after, revertible,
  notRevertible? }] }`, values as `{ value }`, a sensitive one as `{ set: true, fingerprint? }`, `null`
  for no row; a key this release does not know is kept as a sensitive one. A revert is the `before`
  value written back through `PUT` (or `DELETE` for `null`). `bin/platform-config.js history` and
  `revert <rev>` do the same from a core's shell. A write of the value a row holds already changes
  nothing (no revision, no history entry, no restart asked).
- **`validateOnly: true` in the body of `PUT /system/admin/platform-config/<key>`** (or
  `?validateOnly=true`, which wins over the body): every check of the write, nothing written, no second
  factor asked; answers `{ valid: true, key, appliesAt, stepUp }`. Send it in the body: a core that does
  not know it refuses an unknown body parameter (400), where it would ignore a query parameter and
  write. Its own method id (`system.platformConfig.validate`), not recorded by the audit. A value the
  boot checks of its area refuse is now refused at write: 400
  `platform-config-cross-check`, `data.problems`; `bin/platform-config.js` `set`, `import` and `revert`
  refuse it too, unless `--force`.
- **New permission `config:security`** (owner only, platform-only): needed besides `config:write` to
  write or delete a key marked `ownerOnly` (shown in the list and get answers), and to delete the row of
  a key this release does not know (a later release may mark it owner-only). No key of this release is
  marked; the sign-in policy and allow-lists of later releases will be.
- **Secret drift without values:** each core's platform row carries `secretFingerprints` (8 hex
  characters of `HMAC-SHA-256(secret, "pryv-secret-fingerprint:" + key)` for the platform-wide secrets
  of its files), only for a secret the production rule accepts (16 characters at least, not a
  placeholder nor a published development value, whatever `NODE_ENV`): a shorter one has none. `GET
  /system/admin/cores` lists them per core to `config:security` holders only (`{}` for other roles),
  with the core's `release` (64 characters at most).
- **Configuration checks:** `letsEncrypt.atRestKey` is held to the rule of the other required secrets
  when Let's Encrypt is on (a published development value or, in production, a value shorter than 16
  characters refuses the boot; a 32-byte base64 key passes).
- **Files report:** `node bin/platform-config.js files-report` says, for every key set in this core's
  files, environment or command line, whether the line is `removable` (equal to the default or to the
  store value this core applies), `movable` (the store can hold it) or `floor` (it stays, with the
  reason); no value printed. `GET /system/admin/config/effective` gives the same beside `keys`:
  `files: { <key>: { status, reason, layers } }` (the keys and their digests are unchanged; a subtree
  reported as one redacted entry in `keys` is one key in `files`, an array is one key; `files` is left
  out when the report fails, the keys are still answered).

### Platform trail: retention (off by default) and export

- **Platform trail retention**: new per-core key **`audit.platformTrail.retentionDays`** (`null`, the
  default: kept as before; else a whole number of days from 30 to 36500). When set, each core removes,
  at most once a day, the records of its platform trail older than that many days, oldest first, and
  first writes one record of the removal in the trail itself (`admin.platformTrail.pruned`: the
  cut-off, how many records, the first and last removed, `exportRef`: the latest recorded export whose
  range covers them, or `null`; `anchor` reserved as `null`), and reads it back. A removal whose
  record cannot be written or read back (audit storage failure, or audit filters that would not keep
  it) is not done. At most 50,000 records go per pass; a larger backlog goes over the following sweep
  passes. Accounts' own audit trails are not affected. YAML only, on each core (never through
  `/system/admin/platform-config`); the boot and `bin/check-config.js` refuse `0` and any value outside
  the range, and warn under 365 days, when the retention can never apply (audit off, or filters that
  drop the removal record), or when public calls are kept in the trail with no retention.
- **`node bin/admin.js audit export --out <file> [--since <when>] [--until <when>]`**: writes the
  platform trail of this core (or a time range of it, `--since` included, `--until` excluded and at
  least 60 s ago, by default 60 s ago, so that a record still being written is left to the next export)
  as JSON Lines, oldest first, the same bytes for the same records on either audit engine, with
  `<file>.manifest.json` holding the range, count, first and last record and the SHA-256 of the file.
  Both files mode 0600, never overwritten (also by an export of the same name running at the same
  time). The export is recorded in the trail (`admin.cli.trail.exported`: range, count, digest; never
  the path) when the audit filters keep that id; it is refused when this process cannot write that
  record, and exits with status 1 when the record fails once the files are written. Export before the
  retention removes records you must keep elsewhere.
- **Export watermark (opt-in)**: new per-core key **`audit.platformTrail.pruneOnlyExported`** (`false`
  by default; `true` or `false`, anything else refused at boot and by `bin/check-config.js`). When
  `true`, a removal goes no further than the range the exports recorded in the trail
  (`admin.cli.trail.exported`) cover without a gap from the oldest record (an export holds
  `[--since, --until)`, one without `--since` holds everything before its `--until`; consecutive exports
  join), and never past the retention. With no such export nothing is removed and a warning is logged
  with the number of records left. The removal record then carries `diff.pruneOnlyExported: true` and
  `result.exportedUntil`. YAML only, per core, like `retentionDays`; the boot and check-config warn when
  it is on with no retention (the daily pass then removes nothing) or when the filters drop the export
  record. It proves that an export was made, not that it is still kept.
- **`node bin/admin.js audit prune --before <when> --dry-run | --yes`**: removes by hand the records of
  this core's platform trail older than `<when>` (a duration such as `400d`, or an ISO 8601 date-time),
  under the rules of the daily pass: oldest first, at most 50,000 per run (run it again for more), the
  record of the removal (`admin.platformTrail.pruned`, subject `cli` with the OS user, `diff.before`)
  written and read back before anything goes, the export watermark honoured. Refused when `<when>` is
  later than the retention allows (with no retention: 30 days ago at the latest), when its record cannot
  be written or would not be kept, and while another removal of the core runs (the daily pass and the
  command share a window in the platform store; after a run that was stopped, the window expires within
  an hour). `--dry-run` prints the cut, the count, the first and last record and what the watermark
  holds back, and writes nothing. `<when>` (also for `audit tail --since` and `audit export --since /
  --until`) is now read strictly: a duration, a date (00:00 UTC) or an ISO 8601 date-time with its
  zone; a date-time without a zone, trailing text or a day the month does not have is refused instead
  of being guessed.
- **Residual risk, a new manual deletion path:** the command needs shell access as the server's user
  and applies the configuration it is started with, so a `--config` file or an environment override
  can lower a configured retention down to the 30-day floor and turn the watermark off for that run.
  Whatever the files say, it never removes a record younger than 30 days, only an oldest prefix, and
  never without writing the record of the removal first (with the `retentionDays` and
  `pruneOnlyExported` it ran with). Forward the audit syslog channel off the host if the record of a
  removal must survive a later removal.
- The removal record now says what started it: `result.trigger` is `pass` (the daily pass) or `cli`
  (`audit prune`).
- New audit method ids `admin.platformTrail.pruned` and `admin.cli.trail.exported`, in the
  `admin-acts` group (kept in the platform trail by default).
- **Operator action:** with no key set, nothing is removed automatically, but `audit prune` can remove
  records older than 30 days by hand on every core: restrict shell access as the server's user, and
  watch for `admin.platformTrail.pruned` records with `trigger: 'cli'`. Choose the retention period
  with your obligations in mind: 2190 days (six years) for HIPAA or when unsure, 1095 otherwise
  (INSTALL.md, Platform trail: retention and export). To keep an archive of everything removed, make a
  first export without `--since`, export on a schedule after that, and set `pruneOnlyExported: true`.

### Operators: the platform backup carries the runtime DNS records

- A whole-core `bin/backup.js` run (no `--user`) now writes the runtime DNS records of the platform store with its
  platform rows: every `bin/dns-records.js` / `/reg/records` record, the bare domain's row `@` included. The ACME
  challenge records (`_acme-challenge`, `_acme-challenge.<name>`) are left out: they are transient. Before, a platform
  store rebuilt from a backup had none of them, and every core served its own files again (for a platform that serves
  its bare domain from `@`: the MX, CAA, NS and SOA of the files).
- A restore of a whole backup (no `--user`) writes the records the platform store does not hold; the bare domain's row
  is written with the time of the restore (its SOA serial). A record present in the store is kept, also when its value
  differs from the backup's (listed in the report; `bin/dns-records.js load` replaces it). A record the embedded DNS
  would not serve, or under a name an account holds, is skipped and listed. A restore with `--user` writes none. The
  restore report has a new line, `DNS records of the platform: … restored, … already present, … present with another
  value (kept …), … skipped`.
- ⚠ Backups written by earlier releases hold no DNS records: a platform rebuilt from one gets them back only from an
  export. Keep a `node bin/dns-records.js export <file>` next to those backups (restore it with
  `node bin/dns-records.js load <file>`), or take a new whole-core backup once this release runs.
- Correction: the DNS records are keyed by their name in clear also with `platform.piiMode: hashed` (they are
  operator names, not account data), as they have been since hashing became the default. `INSTALL.md` and the
  configuration written by `bin/init.js` said otherwise, and `bin/platform-pii-rotate.js` told operators to write the
  runtime DNS records again after a rotation: not needed, a rotation leaves them as they are.

### Portal: platform portal 0.6.0

- The default portal entry serves the published platform portal 0.6.0
  (https://pryv.github.io/app-web-platform-portal/0.6.0/): the platform configuration page names the cores to restart
  and restarts their workers core after core ("Apply on all cores"), lists the history of changes with revert, and
  has the core check a value before the confirmation; the effective configuration shows, per core, which lines of the
  files can be removed or moved to the platform store; the overview shows each core's release and, to the owner,
  whether the cores hold the same platform-wide secrets. Served on a name of the platform's domain
  (`https://<site>.<domain>/`), the portal finds a core for its administration calls through `GET /hostings` instead
  of calling `reg.<domain>`, which answered 404.

## 2.0.0-rc.98 - 2026-12-03

### Operator notices for this release

Each point is detailed in its section below (or in CHANGELOG-v2-back for the dependencies).

- **Delegation (security):** a delegate token no longer gets a delegate token for another account, accepts a
  delegation invite or creates a controlled account (`403 delegation-chain-not-allowed`); app ids starting with
  `delegation:` are refused at sign-in and registration; delegation's internal accesses are listed without their
  credentials; a client-written `clientData.delegation` is refused also with delegation off. On a multi-core platform
  the rule holds once every core runs this release. A token obtained through a chain before the upgrade does not
  expire on its own: the first account's owner detaches that delegate and invites it again.
- **DNS zone in the platform store:** a DNS core whose files set `dns.records.root.ns` (and `dns.records.root.soa`)
  serves the same NS and SOA after the upgrade. A DNS core without `dns.records.root.ns` now serves the generated NS
  set `<coreId>.<domain>` of every DNS core instead of `core.<domain>`: if your registrar's delegation names
  `core.<domain>`, keep `ns` in `dns.records.root` (or write it to `@`) before upgrading. Where the SOA is
  generated (no `dns.records.root.soa`), its serial is 1 until `@` is first written (it was the boot time). Writes of
  `@` and DNS writes with MX or CAA are refused (`dns-cores-not-ready`) until every core runs this release and has
  started once. Run `bin/dns-records.js` as the server's OS user (`docker exec -u node` in the image): it now records
  its writes in the platform trail and refuses a write it cannot record.
- **Lockdown by permission:** `admin.lockdown.permissions.refused` is new (the `gitops` profile now lists `dns:zone`).
  A release earlier than this one refuses to start with `admin.lockdown.permissions`: remove it before a rollback.
- **Embedded DNS: EDNS(0).** Nothing to configure; keep UDP/53 and TCP/53 open; UDP answers above 512 octets now
  count against `dns.responseRateLimit.perSecond`: watch its warnings after the upgrade.
- **OAuth review:** team members of the owner's group account (`member-of-owner`), and the active delegates of its
  members on the owner's core (`delegate-of-member`), are refused the review acts. Multi-core: an owner holding a
  membership made before this release whose member is on another core has reviewers outside the owner's core refused
  (`membership-unverified`) until that membership is re-issued; review from the owner's core or with the admin key
  meanwhile.
- **Clients:** on the accepting account, a new CMC relationship's `clientData.cmc.appCode` is the app segment of the
  offer's stream; a `none` permission entry needs no `defaultName` and never creates or untrashes a stream; an OAuth
  app-account client publishes each `cmc:` offer on its own scope stream (the core logs a warning otherwise).
- **Managed storage:** `node bin/admin.js managed-storage root create <username>` prints the token of a root the
  2.0.0-rc.97 tool created without printing it (run it again).
- **Dependencies:** `fast-xml-parser` is out of the tree (GHSA-7cfw-w2rf-f3jc, moderate, via the S3 client). Pull
  the new image.
- **Portal:** the default portal entry serves the published platform portal 0.5.0.

### Delegation: no chains, and internal credentials no longer listed

- **A delegate token no longer acts as a delegate (behaviour change, security).** A delegate token is the
  personal-class token an accepted delegate holds on the account it manages. Used on that account, it could ask a
  delegate token for the accounts that account itself manages
  (`POST /<username>/delegations/controlled/<account>/token`), accept a delegation invite for it or create a
  controlled account for it. So a delegate of a delegate obtained an owner-equivalent token on an account whose
  owner never chose it and whose records did not name it. These three calls now answer `403
  delegation-chain-not-allowed` to a delegate token (also inside a batch call); they need a sign-in of the account
  itself. Listing, refusing an invite, dismissing a stale row and inviting another delegate for the account are
  unchanged. On a multi-core platform the rule holds once every core runs this release.
  **Action for operators and account owners:** a token obtained through such a chain before the upgrade is the very
  delegate token the account in the middle holds on the first account (one session per delegate, shared by all its
  clients). Every ordinary use by the account in the middle keeps that session alive, so the copy does not expire
  on its own; it only can no longer be renewed through the chain. To end it, the first account's owner detaches
  that delegate and invites it again, or the delegate signs out with its delegate token and asks a new one.
- **Delegation's internal credentials are no longer returned by the accesses methods.** The accesses the platform
  keeps for a delegation (the control and notify channels, a pending invite's capability, the delegate's token) are
  listed without `token` and `apiEndpoint` by `accesses.get` and `accesses.getOne` (history included), for every
  caller but the access itself; `clientData.delegation` still identifies them. Before, a delegate could read the
  notify credential in its own access list and use it to remove its own record of a delegation while its delegate
  token kept working and the account still listed it; and an account could read its delegate's token. Accesses a
  delegate granted (apps, shares, consents) are unchanged.
- **App ids starting with `delegation:` are reserved (behaviour change, security).** A delegate token is the session
  of the app id `delegation:<delegate>@<host>` on the account it manages. A sign-in of that account naming the same
  app id was answered the delegate's live token, which the account could then use under the delegate's name.
  Sign-in (`auth.login`) and registration now answer `400 invalid-operation` to an app id starting with
  `delegation:` (in any case), before the password is checked.
- **`clientData.delegation` is refused to clients also when delegation is off (behaviour change).** With
  `delegation.active: false`, `accesses.create` and `accesses.update` accepted a client-written
  `clientData.delegation`, which delegation would have trusted as its own once turned on. They now answer `400
  invalid-operation` (`data.id: delegation-clientdata-forbidden`) whatever the setting, as they already did with
  delegation on. Only clients writing this plugin-reserved key are affected.

### DNS: the zone in the platform store (bare domain, MX, CAA, generated NS and SOA)

Operators: the DNS records of the platform's domain can now be managed without editing each core's
files, and a change reaches every core within the 30 s refresh (at once with the new refresh route,
called on each core).

- **MX and CAA on runtime records.** `POST /system/admin/dns/records`, `/reg/records` and
  `bin/dns-records.js` accept `mx: [{ priority, exchange }]` (priority 0 to 65535, a host name, or
  the null MX `{ priority: 0, exchange: "." }` alone: "this name receives no mail", RFC 7505) and
  `caa: [{ flags, tag, value }]` (flags 0 or 128, tags `issue`, `issuewild`, `iodef`, values checked
  per RFC 8659), at most 16 each, at least one on a name (an empty list is a value at `@` only).
  A name with a `cname` holds neither; an MX whose exchange is a CNAME of the platform's domain is
  refused. `dns:write` (owner and operator) as before.
- **The bare domain in the store: the reserved row `@`** (`a`, `aaaa`, `txt`, `mx`, `caa`, `ns`,
  `soa`). Type by type, its value replaces `dns.records.root` of every core's files (an empty list
  means "none"); a type it does not carry stays as the files give it, so nothing changes at upgrade.
  Writing or deleting `@` needs the new permission **`dns:zone`** (owner only, at scope platform,
  a recent second factor); `DELETE /system/admin/dns/records/@` (or `bin/dns-records.js delete @`)
  gives the files back: at once on the core that handled the request (or after
  `POST /system/admin/dns/refresh` on a core), within the 30 s refresh elsewhere and after a CLI
  write. `updatedAt` in `@` is the server's (the time of the write, the SOA serial): a value sent by
  a client is dropped. The platform trail records the bare domain's values before and after (public
  DNS data); other names keep the record kinds only; both record the acknowledgements a write
  carried and the move of a static entry (`adopted`).
- **NS and SOA are generated** when neither `@` nor the files give them: NS `<coreId>.<domain>` for
  every core running the DNS server and not marked unavailable (in core-id order), SOA on the first
  of them, admin `letsEncrypt.email` else `hostmaster@<domain>`, serial the time of the last write
  of `@`. `@` may override `ns` and the SOA fields `admin`, `refresh`, `retry`, `expiration`,
  `minimum`. **Upgrade note:** a DNS core without `dns.records.root.ns` used to seed NS
  `core.<domain>` in memory at boot; it now serves `<coreId>.<domain>` of every DNS core. Installs
  made by `bin/init.js` use `core.id: core`, so a single-core one serves the same name. Otherwise,
  if your registrar's delegation names `core.<domain>`, keep `ns` in `dns.records.root` or write it
  to `@` (`ns: ["core.<domain>"]`). The `A core.<domain>` record is still written from
  `dns.publicIp`. The generated SOA serial is 1 until `@` is first written (it was the boot time):
  harmless without zone transfers, but a zone checker comparing serials sees it go down once.
  A core that no longer runs stays in the generated NS set until its core-info row is marked
  unavailable or `ns` is set in `@`.
- **Static entries move to the store.** An owner (`dns:zone`) may write a record under a name held
  by a core's `dns.staticEntries` (refused as `dns-name-reserved` before): the other cores serve it
  within their refresh; the file entry still wins on the core that has it, until removed from its
  file.
- **Guards** (409): `dns-cores-not-ready` while a core-info row has no `release` (a core of an
  earlier release, which would drop the `@` row or a whole row holding MX or CAA, so the name would
  stop resolving there; also a core that has not started since the upgrade, or no longer exists):
  `bin/dns-records.js load --force` passes it;
  `dns-caa-blocks-certificates` when `letsEncrypt.enabled` and a write changes the CAA set at `@`
  or at a name the platform serves over TLS itself (a core id, `reg`, `access`, `mfa`, a hosted
  site, the OAuth issuer label) to one that no longer allows `letsencrypt.org` (repeat with
  `acknowledge: ["caa-blocks-certificates"]`; with another ACME directory a warning only; a write
  that keeps the stored set is not asked again);
  `would-lock-out` when no name of an `@` NS set resolves, through the platform's own records, to a
  core running the DNS server (`acknowledge: ["ns-delegates-away"]`). An unknown acknowledgement
  name answers 400.
- **New routes** (`dns:read`): `GET /system/admin/dns/zone` answers what this core's DNS serves:
  the bare domain type by type with its source (`store`, `files`, `generated`), this core's static
  entries compared with the store, the names the platform answers itself, the cores not ready, and a
  `digest` of the store rows the core loaded; `POST /system/admin/dns/refresh` reloads them first
  (at most once per second per core). Comparing the digests of every core after a write shows that
  all of them serve it. `dnsServer: true` when the core's DNS server answered; `dnsServer: false`
  with `noAnswer: false` when the core runs none (the zone is computed from the store); with
  `noAnswer: true` (and `refreshed: false`) when its DNS server did not answer in time: the view
  is computed for display only and confirms nothing.
- **`bin/dns-records.js`** prints the values before and after of every write or removal of `@`.
  `load --replace` keeps `@` when the file has none (a file exported before it existed);
  `--replace-apex` removes it too.
- **Lockdown `permissions.refused`, and the `gitops` profile refuses `dns:zone`.** A new
  `admin.lockdown.permissions.refused` list refuses the acts only a permission allows (403
  `admin-lockdown-permission`, administrator sessions and the admin key alike, `/reg/records`
  included); `dns:zone` is the one this release knows: writing or deleting `@`, and moving a static
  entry of the files to the store; while it is refused, `/reg/records` also refuses a new record
  under a name the platform answers itself (a core id, a service or hosted-site name, the issuer
  label). The `gitops` profile now lists it, so no store row written through the API hides the
  files' zone; ordinary runtime records stay writable. Rows already in the store are kept: a core
  warns at boot (`[admin-lockdown-permission]`) while `@` or a row under a static entry exists,
  naming `bin/dns-records.js delete`. A release without this setting refuses to start with it (on
  a rollback, remove it).
- **`bin/dns-records.js` leaves a platform-trail record** of every write and removal (`@`
  included), as the administration routes do: `admin.cli.dnsRecords.set` / `.delete`, subject
  `cli` with the OS user, the name, the record kinds (for `@` its values before and after),
  `adopted` when a new row takes a static entry's name, and `force` on a write done with
  `--force`. A write whose record this process cannot write is refused before anything is done
  (run the tool as the server's OS user; `--dry-run` warns that it would be); when the trail
  becomes unwritable during a run, the tool ends with exit status 3.
- **Core-info rows** now carry `release`, `dns: true` on a core running the DNS server, and
  `domainMismatch`: the first core records the platform's domain in the store; a core whose
  `dns.domain` differs logs an error at boot and reports `domainMismatch: true` (it still boots).
- **Fixed:** a `dns.records.root.mx` of priority 0 was served as 10, and CAA flags were not checked
  (`|| 0`); an MX without a priority in the files is still served as 10. `dns.records.root.mx`
  exchanges are normalised like store rows (lowercase, one trailing dot stripped). Every
  `dns.records.root.caa` record earlier releases served is still served (any tag such as
  `issuemail`, any flags octet); one the platform store would refuse is logged, since it cannot be
  moved to `@` as is.

### Embedded DNS: EDNS(0)

The embedded DNS server (`dns.active: true`) now implements EDNS(0) (RFC 6891). Before, a query
carrying an OPT record was answered without one, which strict resolvers reject (for example
`dig +trace` reported `expected opt record in response`).

- A query with an OPT record gets an OPT in every reply (answers, NXDOMAIN, REFUSED, truncated and
  rate-limited replies, FORMERR / NOTIMP): UDP payload size 1232, EDNS version 0, no options. The
  query's DO bit is echoed as RFC 3225 requires; the zone is unsigned and no DNSSEC record is served.
- UDP answers to such a query may be up to the size the client offers, at least 512 and at most 1232
  octets, before being truncated (TC set). Without an OPT the limit stays 512 octets; TCP is unchanged.
- A UDP answer sent whole above 512 octets now counts against the per-network response rate limit
  (`dns.responseRateLimit.perSecond`) whatever the name (apex, `reg` / `access` / `mfa` / `lsc`,
  hosted sites, `dns.staticEntries`, core and account names); past it the answer is dropped or sent
  truncated (`slip`) as for account lookups, and a real resolver retries over TCP. So the larger
  answers EDNS allows cannot be drawn unmetered with a forged source address. Answers of 512 octets
  or less on the names that were not limited stay unlimited; TCP is not limited.
- An EDNS version above 0 is answered BADVERS. A malformed OPT (owner not the root, bad option
  framing, more than one OPT, which RFC 6891 section 6.1.1 makes FORMERR) is answered FORMERR, and
  without an OPT so the client falls back to plain DNS.
- Operators: nothing to configure. A larger UDP answer (for example several TXT records) now reaches
  EDNS resolvers in one datagram instead of a retry over TCP, so keep UDP/53 and TCP/53 both open as
  before.

### OAuth review: a team member no longer reviews its group's applications

- The separation of duties of `/system/admin/oauth` now also covers **members of the owner's account**
  (a group account's team): an administrator session whose account holds an active membership of the
  account that owns the client, or of the publisher, is refused `approve`, `unvalidate`, `resume`,
  `submission/approve`, `submission/reject` and every publisher decision with `403
  review-conflict-of-interest`, `data.reason` `member-of-owner`. Any membership of that account counts,
  whatever its team and level; a request not yet accepted, and a membership ended or expired, do not.
  `suspend` stays open. As before the owner's home core decides, a failed lookup answers `503
  review-conflict-unavailable`, and the admin key is not concerned.
- New `data.reason` `membership-unverified`: a membership recorded without its member's account id (made
  before this release, or by a member's core of an earlier release) whose member the owner's core cannot
  tell apart from the administrator (neither account is on that core). Another reviewer, one of the
  owner's core, or the admin key decides. **Multi-core operators:** an owner holding one membership made
  before this release whose member is on another core has every reviewer not on the owner's core refused
  (`membership-unverified`) until that membership is re-issued (the member leaves and asks again, the owner
  accepts, once every core runs this release); meanwhile review from the owner's core or with the admin key.
- A membership now records its member's account id (`clientData.cmc.membership.memberUserId`), stamped by
  the member's core on the membership request (`requesterUserId`, membership offers only); a
  `requesterUserId` written by the client is removed from every offer.
- A membership is what the owner's side recorded of the offer it accepted: the account-id match is a
  guarantee only for offers minted by a platform core, and an owner accepting an offer served by a host it
  controls can record a chosen reviewer as its member (refused for that owner) until membership offers are
  verified as coming from a platform core. `suspend`, another reviewer and the admin key stay open; every
  refusal is in the platform trail.

### OAuth review: a delegate of a team member no longer reviews the group's applications

- The separation of duties of `/system/admin/oauth` now also covers the **active delegates of the
  members of the owner's account**: an administrator session whose account is an active delegate of an
  account holding an active membership of the owner (or of the publisher) is refused `approve`,
  `unvalidate`, `resume`, `submission/approve`, `submission/reject` and every publisher decision with
  `403 review-conflict-of-interest`, `data.reason` `delegate-of-member`. `suspend` stays open; the admin
  key is not concerned; a failed lookup answers `503 review-conflict-unavailable`.
- New `data.reason` `member-delegation-unverified`: a member's active delegate recorded without its
  account id that the owner's core cannot tell apart from the administrator (a reviewer whose account is
  on the owner's core is not concerned), or a member with 1000 active delegation records or more (every
  session refused). The answer names no member; it is lifted when the member re-attaches or drops that
  delegation, or the owner ends the membership; meanwhile a reviewer of the owner's core or the admin
  key decides (`docs/oauth2.md` § 3d).
- Only **active** delegation records are read, for the owner and for its members: invited and stale
  records no longer count toward the read limit of 1000, which before made `delegation-unverified` reachable
  with records in any status.
- The owner's reason precedence: a delegation record naming the administrator now answers
  `delegate-of-owner` also when it comes after a record that cannot be told apart, or in a list at the
  read limit (before: `delegation-unverified`). Both are refused as before.
- Limit: the delegates of a member are read on the owner's home core, so only for members whose account
  is on that core. A member on another core is not read: its delegates are not seen by this rule.
- Nothing changes for delegate tokens: what a delegated session may read or do is as before.
- Docs: detaching a delegate does not revoke the relationship credentials (CMC endpoints, a membership's
  endpoint included) it already read from the account's `:_cmc:inbox`; the account rotates them by ending
  the relationship and creating it again (CMC README, `docs/oauth2.md`).

### Behaviour change (CMC): the accepter's `clientData.cmc.appCode` is the requester's app scope

- The accepter's data-grant took its `clientData.cmc.appCode` (and its default access name
  `cmc:<app>:<user>@<host>`, `cmc-member:<app>:...` for a membership) from the request's
  self-declared `requesterMeta.appId`, while the requester's side takes it from the stream the
  request was written on. A request published on `:_cmc:apps:my-app:study-A` with
  `appId: 'example-app'` left the two accounts with different app-codes for one relationship. The
  accepter now uses the app segment of the request's stream (`my-app`), stamped on the offer as
  `originStreamId`; `requesterMeta.appId` is only used for an offer without it (older requester
  cores). The accept delivered to the requester carries the same value (`requesterAppCode`).
- **Clients reading `appCode`:** on the accepting account, a relationship created from now on carries
  the scope's app segment where it used to carry `requesterMeta.appId` (the two are equal when the
  app uses its app-code as `appId`). A grant minted before has its `appCode` realigned when the
  requester's back-channel arrives through it, only when the delivered value is the app named by
  the grant's own `scopeStreamId`. `requesterMeta.appId` stays display metadata.

### Behaviour change: a `none` permission needs no `defaultName` and never creates a stream

- **`accesses.checkApp`** refused a `none` entry without `defaultName` (`invalid-parameters-format`),
  so an auth request masking a stream (`[{ streamId: 'diary', level: 'read', defaultName: 'Diary' },
  { streamId: 'diary-private', level: 'none' }]`) could not pass the authentication page's check.
  A `none` entry now needs no `defaultName`: one given is dropped, the entry comes back with the
  stream's `name` when the stream exists, and it is never given an alternative name proposal (no
  `item-already-exists` notice) nor refused as an account field name.
- **`accesses.create` / `accesses.update`** (personal access) no longer create nor untrash the stream a
  `none` entry names, even with a `defaultName` (which created an empty stream, or brought a trashed
  one back, only for the access to be denied it). Other levels, `create-only` included, are unchanged:
  a stream entry still needs `defaultName` in `accesses.checkApp`, and still creates or untrashes its
  stream with it.

### Fixed: managed store root listing and the `bin/admin.js` root mint

- **`streams.get` with `parentId: ':_managed:'`** answered `403 forbidden` to the account holder's
  personal token and to its apps whenever the user policy held no entry for the store root (the
  guide's example policy), while naming a stream of the store worked. It now lists the part of the
  store the access may see: the streams at `read` level or above (for the personal token also
  `create-only`; for an app of the holder, the narrower of its own grant and the policy), each
  subtree once and without the streams withheld inside it, a listed stream whose parent the access
  may not see shown with `parentId: null` (a visible stream under a withheld ancestor included, listed
  on its own). An access that may see nothing there is still refused (`403`), as before; no read or
  write right changes. With a policy covering the store root, the listing (which came back empty for
  the personal token) now holds the root's tree minus the withheld streams and their subtrees (a
  visible stream under a withheld one is read by naming it as `parentId`).
- **`node bin/admin.js managed-storage root create <username>`** minted the root on a core that
  derives `service.api` from `dnsLess.publicUrl` (or `core.url` and `dns.domain`), then failed
  with `Cannot read properties of undefined (reading 'replace')` without printing its token. The
  tool now derives `service.api` as the API server does at boot (from the core's configuration
  files, environment and `--config` file) and prints the token and the same `apiEndpoint` as the
  administration route. Without any `service.api` it refuses before creating anything, saying so;
  the route `POST /system/admin/managed-storage/accounts/{username}/root` answers the same case with
  `400 invalid-operation` (was `500`). To get the token of a root minted by the failing release, run
  `managed-storage root create` again: it prints the existing root (recorded as `created: false`).

### OAuth: one scope stream per `cmc:<name>` offer (documented, warned)

- An app-account client's `cmcOffers` must each be published on their own scope stream (the offer's
  first `:_cmc:apps:*` stream). Between one account and the app account, a consent on a scope stream
  replaces the previous one on that stream (the cross-account messaging rule of 2.0.0-rc.90), so with
  two offers on one scope stream, authorizing one ended the user's grant of the other and its
  sessions (their refresh tokens answer `invalid_grant`), and authorizing the other again ended the
  first. Nothing is refused: the core logs a WARN, once per client and scope stream, when a consent
  ends a grant of the same app on the same scope stream, and `bin/oauth-client.js create` / `update`
  print a reminder when a client registers several offers (an offer's scope is known only once it is
  read through its capability, which registration does not do). `docs/oauth2.md` § 1b.

### Administration: the account list carries the account fields the platform shows

`GET /system/admin/users` (`users:read`) now gives, for each account, the account fields marked
`isShown` in `custom.systemStreams` (a platform's custom fields, `storageUsed`, ...) next to
`username`, `id`, `email`, `language` and `core`. Hidden fields (`appId`, `invitationToken`,
`referer`) and the password are never listed. Nothing else changed: same paging, same audit record.
The platform portal offers them as columns of its account list.

### Operator tool: rebuild the account rows of a platform store lost or partly restored (`reconcile-user-cores --fields`)

- **New pass `node bin/reconcile-user-cores.js --fields`.** It checks the unique and indexed platform rows of
  this core's accounts (`user-unique/`, `user-indexed/`) against their account stores, the source of truth:
  account unique fields, the primary email and every extra email that is not pending, the aliases, and the
  indexed fields (language, appId, custom indexed fields). Until now only the primary email row had a repair
  (`--emails`). It REPORTS by default (`--dry-run` accepted, changes nothing); `--apply` claims each missing
  unique row, never over another holder (a value another account holds is a conflict, listed with its holder:
  a username in cleartext mode, a token in hashed mode, resolve it by hand), and writes each missing indexed row
  or one holding another value. A row is written only when a second read after the settle delay (`--settle`,
  default 10 s) still finds it so, and only while the account is still indexed under the same name, has no
  unfinished erasure and is not routed to another core; an account deleted or renamed during the writes has them
  taken back. `--user-id <id>` (repeatable) limits the pass, report included.
- **Nothing is deleted.** Rows an account owns but no longer holds are listed only. Third-party sign-in bindings
  (`sso-*`) are platform-only and never written: a copy of the platform store is their only source.
- **Storage guard.** An account whose store cannot be read, or reads empty, is listed and never healed from;
  when most accounts are, nothing is written (a wrong storage path or `--config` is more likely). An empty users
  index facing routing rows of this core is refused (exit 3) unless `--force-empty-local`.
- **Exit codes:** 0 clean or applied, 2 conflicts remain, 3 empty-index refusal, 1 failure (an account that could
  not be read or reconciled).
- Run it once per core, best with the core's API stopped: with it running, an update in flight can leave a row
  for the next run, and an account deleted while its name is registered again by a new account during the
  writes can leave its former indexed values (its language, for instance) on the new account's rows until the
  next run reports them as holding another value and writes them over. `--emails` is unchanged (it still
  writes by default). INSTALL.md gains a recovery runbook for a single core whose platform store was lost: the
  order of the repair passes, and what only a backup restores.

### Platform integrity check: the username reservation of a pre-registered account

The platform integrity check (`GET /system/check-platform-integrity`, the last step of the runbook above) no longer
reports, as data of an unknown account, the username reservation that an admin pre-registration
(`POST /system/users/validate`) writes and keeps once the account is registered. A reservation of a name no
account holds is still reported.

### Fixed: `bin/backup.js --help` restore exit codes

- `bin/backup.js --help`: the restore exit codes are no longer listed as applying only with
  `--verify-integrity`. Codes 3 (nothing restored: every account of the backup was erased after it)
  and 4 (an erasure record could not be marked restored) apply to every restore, 1 also means an
  error; only 2 and the integrity meaning of 1 need `--verify-integrity`. Behaviour unchanged.

### Docs: a CMC scope request is checked for its shape only on the collector's core

- The CMC README, implementers' guide and internals said the collector's core pre-validates a
  `consent/scope-request-cmc` against the permission-chain rules before delivering it, failing the
  trigger with `scope-update-offending-children`. No such check exists, nor that reason: the
  collector's core checks the content's shape at write (`cmc-invalid-event-content`) and delivers.
  The chain rules are enforced on the user's core when the user accepts
  (`consent/scope-update-cmc`: `cmc-insufficient-permissions` or `cmc-offer-invalid-permissions`,
  nothing applied, nothing delivered back). No behaviour change.

### Portal: platform portal 0.5.0

- The default portal entry serves the published platform portal 0.5.0
  (https://pryv.github.io/app-web-platform-portal/0.5.0/): its DNS page shows and edits the platform's whole zone (the
  bare domain, MX and CAA records, the configuration files' entries, where each core stands) and respects a core's
  lockdown of `dns:zone`; it links the account app's second-factor page when administrators must sign in with one;
  the account list picks the cores to search, the page size and its columns (the account fields the platform shows);
  the effective configuration is a tree with key descriptions; the OAuth review words the team-member refusals.

## 2.0.0-rc.97 - 2026-12-02

### Operator notices for this release

Each point is detailed in its section below (or in CHANGELOG-v2-back for the dependencies).

- **Dependencies:** `ws` 8.23.1 fixes a memory exhaustion reachable through the socket.io endpoint (GHSA-37g9-w4hg-h9qr,
  rated high by the advisory); `node-forge` 1.4.4 (GHSA-w73w-hhm4-q25p, low). Pull the new image.
- **Auto-deletion sweep:** the deletion guards run strict. An account whose guard cannot decide is now held (counted
  as blocked, `reason: guard-unavailable`) where it used to be erased; watch the sweep's `blocked` count after
  upgrading.
- **Group accounts:** members can no longer delete chat messages (they could before); new settings
  `cmc.memberAccess.chatRatePerMinute` (default 60) and `cmc.memberAccess.chatBurst` (default 120) bound a member's
  chat replies.
- **Managed user storage** is off by default (`managedStorage.active: false`): nothing to do unless the platform
  turns it on. Before turning it on: give each core its own managed location (a location stamped by another core
  refuses to boot); with SQLite in Docker, set `storages.managed.sqlite.path` to a mounted path (the default is
  refused); state the legal basis and period of the retained data and set `managedStorage.retentionDays`. A backup
  holding managed data restores onto a core without the store only with `--skip-managed`. Guide:
  `docs/managed-storage.md`.

### Managed user storage: platform-controlled streams and events per account

Not BREAKING: off by default (`managedStorage.active: false`), nothing changes until a platform turns
it on. Operator and integrator guide: `docs/managed-storage.md`.

- **New built-in store `_managed`** (stream ids `:_managed:<id>`, root `:_managed:`), mounted on every
  account when `managedStorage.active` is true: streams and events (usage records, budgets, service
  secrets) under the control of the platform owner, reached with the standard methods (`streams.*`,
  `events.*`, batch, socket.io). It is not covered by a `*` permission, `events.get` without `streams`
  never includes it and `streams.get` at the root does not list it: name `:_managed:` streams (or
  `parentId: ':_managed:'`). Refused in this version with `invalid-operation`: attachments and
  high-frequency series event types; an event's `streamIds` must all be in the store and a stream
  cannot move between stores (`invalid-request-structure`). Alias spellings (`:local::_managed:x`) are
  the same stream; an in-store id starting with a colon is refused at creation (`invalid-item-id`).
  Scoped notifications (webhook `scopes`, socket.io subscriptions) of a change in the store reach an
  access only while it can read the stream at that moment. Fixed on the way: a scope on a stream of
  any store other than the local and account ones never matched (its prepared ids lacked the store
  prefix the change carries).
- **Platform accesses.** `POST /system/admin/managed-storage/accounts/:username/root`
  (`system.managedStorage.createRoot`, `managedStorage:write`, recent second factor) mints the
  account's root access, or answers the existing one: `{ userId, access: { id, token, apiEndpoint }
  }`, an `app` access named `platform:root` holding `manage` on `:_managed:`, no expiry.
  `DELETE` on the same path (`system.managedStorage.deleteRoot`) deletes it and every access it
  created (`{ userId, accessDeletion, relatedDeletions }`; the data stays).
  `GET /system/admin/managed-storage/accounts/:username` (`system.managedStorage.getAccount`,
  `managedStorage:read`) answers `{ enabled, userId, streams, events }`. Accounts of the called core
  only: another core's, or an unknown one, answers 404, as every route while the store is off. An
  account holding an access named `platform:root` from before these names were reserved gets
  `invalid-operation` from the mint, naming that access (`data.accessId`). The
  root creates the platform's service accesses with the standard `accesses.create` (`shared` only,
  within its levels): the server stamps `clientData.managedStorage = { role: 'child', rootId }` and
  prefixes the name with `platform:`; stream permissions outside the store and `randomAlias` are
  refused (`invalid-operation`); a platform access creates no webhook and no shared secret (it holds
  `webhooks` and `secretSharing` as `forbidden`). No token rotation: delete the root and mint again.
- **Platform accesses are invisible to the account holder.** For any access that is not a platform
  access: `accesses.get` (and `includeDeletions`) leaves them out, `accesses.getOne / update /
  delete` answer `unknown-resource`, `accesses.checkApp` never matches one, no `accessesChanged` is
  sent for one. **A `clientData.managedStorage` key in an `accesses.create` or `accesses.update` body
  is refused (403)**, and access names starting with `platform:` (any letter case) are refused to
  every creator other than a platform access (403). Administrators still see them
  (`GET /system/accesses/:accessId`).
- **User policy `managedStorage.userAccess.permissions`** (platform-wide, platform store, writable
  through `/system/admin/platform-config` with `config:write` plus `managedStorage:write` at platform
  scope and a recent second factor; capability `managedStorage`): stream permissions of the managed
  store in Access-permission format (at most 100, levels `read`, `contribute`, `manage`,
  `create-only`, `none`). It gives the personal token its level there and caps every access the
  holder creates (the narrower of its grant and the policy, decided at use: narrowing the policy
  narrows them at once); creating or updating an access above it is refused (403). Default `[]`: the
  holder sees nothing of the store. A value that fails the check at use gives nothing. The `gitops`
  lockdown profile lists it read-only. A managed stream it does not cover (or covers with `none`),
  for the holder and the accesses it caps, answers every method naming it as an absent stream
  (`unknown-referenced-resource` / `unknown-resource`, never `forbidden`): its existence is not told.
- **`service.info` `features.managedStorage: true`** when the store is active (absent otherwise; an
  explicit `service.features.managedStorage` wins), so an export tool knows to ask for it.
- **Retention after account erasure.** Every erasure (holder, `DELETE /system/users/:username`,
  auto-deletion) runs a new step once the account's accesses are gone: with
  `managedStorage.onUserDelete: keep` (default) the account's managed data is kept under a retention
  record (user id, erasure time, core, keyed username hash, never the name); with `erase` it is
  purged. The platform tokens go with the account. The **erasure ledger row gains `managedData:
  'none' | 'erased' | 'retained'`** (additive, row version unchanged; `GET /system/admin/erasures`,
  `bin/erasures.js --list` prints `managed <x>`).
- **Retained data routes**, on the core that held the account, never cached, every call in the
  platform trail: `GET /system/admin/managed-storage/retained` (`limit`, `skip`; `{ retained: [view],
  total }`), `POST .../retained/lookup` (`{ userId }` or `{ username }`, matched through the ledger's
  keyed hash; `{ retained: [view] }`), `GET .../retained/:userId/streams` (`{ streams }`),
  `GET .../retained/:userId/events` (`streams`, `types`, `fromTime`, `toTime`, `limit` up to 10000,
  `skip`, `sortAscending`; `{ events }`), all `managedStorage:read`; `DELETE .../retained/:userId`
  (`managedStorage:delete`, recent second factor) purges data and record. A view is `{ userId,
  deletedAt, retainedAt, coreId, usernameHash, usernameHashKeyId, origin, deletedAtSource, streams,
  events }`; `origin` is `'orphan'` for adopted orphan data (null otherwise), `deletedAtSource`
  (`'ledger' | 'adoption'`) is set for orphans only. A live account
  id of the core is never retained data (404), nor an id outside 3 to 64 of `A-Z a-z 0-9 _ -`. A
  lookup by username on a core whose erasure-ledger key cannot be built answers `invalid-operation`.
- **Retention period** `managedStorage.retentionDays` (whole days, null by default: kept until
  purged): the pass after each account auto-deletion sweep purges older retained data
  (`admin.managedStorage.retentionExpired` in the platform trail). The same pass **adopts orphan
  managed data into retention** (data of an id that is neither a live account of the core nor
  retained, e.g. an account erased while the store was off), on the second pass that sees it, and
  never purges it on that ground; each adoption is recorded as `admin.managedStorage.orphanAdopted`.
- **New administrator permissions** `managedStorage:read`, `managedStorage:write` (step-up),
  `managedStorage:delete` (step-up), held by `owner`; none platform-only, so a core-scoped grant is
  meaningful. The routes are not `break-glass`. **New capability** `managedStorage`, offered while the
  store is active.
- **New configuration keys**: `managedStorage.active`, `managedStorage.userAccess.permissions`,
  `managedStorage.onUserDelete`, `managedStorage.retentionDays` (platform-wide; the boot refuses a
  malformed `onUserDelete` or `retentionDays`), `storages.managed.engine`, `storages.managed.postgresql`
  (a database of its own), `storages.managed.sqlite.path` (per core; refused inside the users
  directory).
- **Audit.** Calls made with platform accesses are recorded in the account's audit like any access's
  (method, access id, query, never content) and the holder reads them in `:_audit:`. New platform-trail
  method ids: `system.managedStorage.getAccount`, `.createRoot`, `.deleteRoot`, `.listRetained`,
  `.lookupRetained`, `.getRetainedStreams`, `.getRetainedEvents`, `.deleteRetained`;
  `admin.cli.managedStorage.rootCreated`, `.rootDeleted`; `admin.managedStorage.retentionExpired`,
  `admin.managedStorage.orphanAdopted`.
- **Command-line tools.** `bin/admin.js managed-storage status <username>` (also lists accesses
  holding a reserved `platform:` name without being platform accesses), `managed-storage root create
  <username>` (prints the token, recorded in the platform trail at every print, `created: 'false'`
  for an existing root), `managed-storage root delete <username>`. `bin/backup.js` carries the
  managed data (per account) and the retained data (per core, whole-core backups); new restore flag
  `--skip-managed` (a core without the store refuses such a backup otherwise). A restore never
  replaces managed data the core holds for a retained id, even with `--overwrite` (purge it through
  the retained route first).
  `bin/integrity-check.js` checks the managed events too (`managed-events=`), and retained data with
  `--user <retained userId>` or `--retained` (managed data only).

**Operator notices.**
- Give each core its own managed location (PostgreSQL tables or database, SQLite root), never shared
  with another core: the retained routes and the sweep judge whether an account exists on this core
  only. **The first boot with the store active stamps the location with the core's id** (`core.id`,
  `single` when unset; table `managed_meta`, or `.core-id` at the SQLite root) **and a core finding
  another core's id there refuses to start**, naming `storages.managed`. A core whose `core.id`
  changes clears the stamp of its own location first (see `docs/managed-storage.md`).
- **Docker with SQLite:** the default managed root `/app/var-pryv/managed-users` is not on a volume
  and the boot refuses it; set `storages.managed.sqlite.path` to a mounted path (e.g.
  `/app/data/managed-users`) before turning the store on.
- Retained data outlives an erasure request by design: state its legal basis and retention period
  before turning the store on, and set `managedStorage.retentionDays` accordingly.
- A managed database of its own that is down holds every erasure of the core unfinished (error
  answered, completed by the sweep once it is back).

### Auth requests: consent check on accept

- **Fixed:** an auth request carrying a `consent` sidecar whose `requestedPermissions` name a stream through a
  store-prefixed or aliased id (`:local:diary`, `:local:` for the whole local store, `:account::system:email`, nested
  prefixes such as `:local::local:diary`) could never be accepted. Access creation stores those ids in their canonical
  form (`diary`, `*`, `:system:email`), and `POST /reg/access/:key` with `status: 'ACCEPTED'` compared that stored
  access with the consent form spelling by spelling, so it answered `400 invalid-consent-grant` (`reason: 'not-subset'`)
  for an access that matched the offer exactly. Both sides are now compared on canonical stream ids; an access that
  differs from the offer (a stream never offered, another level, a dropped mandatory entry) is still refused as
  before. In a refusal, `error.data.offending` now names streams by their canonical id. `mandatory` and `optIn` in the
  sidecar still name entries by the exact id used in `requestedPermissions`.
- **Fixed (low):** the same check read the access behind the posted token through the access cache. On a core
  running several API workers, a copy cached just before the auth page changed that access (an in-place update of an
  existing app access) could be judged instead of the stored one for a short window, accepting a grant wider than the
  offer or refusing a valid one. The check now always reads the access from storage. When the account lives on
  another core, that core's `access-info` still answers the check through its own cache.

### Administration follow-ups: strict guards in the auto-deletion sweep, legacy invitation cap, publishers total, step-up refusals recorded

- **Auto-deletion sweep, behaviour change for operators:** the deletion guards now run strict in the sweep, as
  they do for an erasure from an administrator session. A guard that cannot decide (for instance the delegation
  guard when the core of an account this one controls does not answer) now holds the erasure, where it used to let
  it go on. The account is kept, counted as blocked (not erased), logged once (`warn`, "is due but its deletion is
  refused") and mailed once like any held erasure (`reason: guard-unavailable`); every later pass asks again and
  erases it once the guard answers. An objection that names what it objects to while some relationships stayed
  unchecked is recorded as `deletion-guard`. Watch the `blocked` count of the sweep's summary line after upgrading.
- **`GET /reg/admin/invitations/post`** (admin key, legacy): the same limits as `POST /system/admin/invitations`.
  At most 10 000 invitation rows stored, consumed ones included: past it `409 invitations-limit`,
  `data: { limit, stored }`, nothing written. `message` must be a text of at most 500 characters without control
  characters (C0, DEL, C1, bidirectional controls): `400 invalid-parameters-format` otherwise.
- **`GET /system/admin/oauth/publishers`** answers `total`: the rows the `status` filter keeps, after the region
  rule, before `skip` / `limit` (as `GET /system/admin/oauth/clients`).
- **A step-up refusal of the `/system` gate is recorded:** an administrator session refused for want of a recent
  second factor (403 `forbidden`, `data.stepUp: true`; the routes needing `roles:grant`, `claimCodes:mint`,
  `users:delete`, `managedStorage:write`, `managedStorage:delete`) is now recorded in the platform trail as a refused
  act of the route's method id, by the session (`subject` with its user id, role, scope and short session id, never
  the token), the record's `target` being `{ stepUp: true }`. The refusals a method makes itself were already
  recorded.
- `bin/check-config.js`: when `hostedSites` names sites, one note says their names are not checked against the
  accounts there (no database), that the core refuses to boot when an account (or a core id) holds one, and how to
  check a name (`GET /reg/<name>/check_username`).
- Docs (`docs/oauth2.md`): a client built on Node's `fetch` sends a request answered `421 not-home-core` once more
  by itself, so one refused call can leave two refusal records; the answer stays a 421.

### Platform trail: the record of a trail read

- The `system.audit.read` record (written at the first read of `GET /system/admin/audit` by a reader with a given
  filter set in an hour, since 2.0.0-rc.96) no longer holds `query.fromTime` / `query.toTime`. The window covers
  every time range read with the same filters, so the range of its first read understated what was read. The
  record keeps who read and the filters (`methodId`, `subject`, `target` or `targetHash`, `usernameHash`).
- A read whose record could not be written (an audit storage failure; the read is still answered) no longer
  silences that reader and filter set for the hour: the next read with the same filters writes the record.

### Cross-account messaging: an app access holding a relationship's scope can end it

- `consent/revoke-cmc`: an app access holding `contribute` or `manage` on a relationship's scope stream can now end
  that relationship (a member's app can leave a group without the personal token).
- The rule, at write and at dispatch alike: the writer may delete the relationship access (the `accesses.delete`
  rule, unchanged), or it is an `app` access, the target is a `counterparty` relationship (never a membership seen
  from the group's side) whose scope is known, and the writer holds `contribute` or `manage` on that scope
  (`create-only` and `read` do not suffice). Shared accesses, a membership included, never take the second branch.
  Refusals keep `cmc-revoke-forbidden`. Applies on both sides of a relationship. A `*` permission at `contribute`
  or `manage` counts as holding every scope: an app with `*` at `contribute` or `manage` can end every relationship
  of the account.
- This widens the revoke rule of 2.0.0-rc.96 ("a refused consent revoke could be carried out later by the retry
  loop"): an app token revoking a relationship access the plugin created itself (the back-channel on the accepting
  side, a membership seen from the member's side) no longer needs a personal token when it holds `contribute` or
  `manage` on the relationship's scope stream; an app without either is still refused at write with
  `cmc-revoke-forbidden`, and shared accesses never take this branch.

### Group accounts: a member can reply on a patient's chat

- A member can reply on a patient's chat stream of its teams. The message is sent as the group and carries
  `sentBy`, the member, set by the platform and forwarded to the patient. Members cannot update or delete chat
  messages (changed: deleting was possible). New refusal `cmc-member-chat-rate-limited` (HTTP 429) and settings
  `cmc.memberAccess.chatRatePerMinute` / `chatBurst`.
- The write: `message/chat-cmc` through the membership on `<invite scope>:chats:<patient slug>`, one stream, with
  `contribute` or `manage` there (a `create-only` membership is refused). The group's core removes a client
  `content.from` and `content.sentBy` and stamps `sentBy: { username, host }` from the membership; the patient's
  core keeps a delivered `sentBy` only when it is exactly two plain strings and names neither the receiving account
  nor one of its own members, else drops it (never refuses it). Readers always show `from`, and `sentBy` under it
  as the statement of `from`'s core, never as the author on its own. A
  `sentBy` sent by any other writer is dropped on create, and an update keeps the stored value. Still refused with
  `cmc-member-channel-not-supported` (403, `error.data.reason`): a chat on the member's own slug or another
  membership's, alerts and acks, and any chat update by a membership. A membership's delete or trash of a chat
  message: 403 `cmc-protected-event-write`. Budget per membership for the whole core: `chatBurst` (120) from idle,
  then `chatRatePerMinute` (60), answered `429` `too-many-attempts` with `Retry-After` and
  `error.data.retryAfterSeconds`. A patient core older than this release stores `sentBy` as sent.

### Cross-account messaging: a record of each accepted relationship (`consent/relationship-cmc`)

- The requester's core now keeps one `consent/relationship-cmc` event per accepted relationship on the invite's
  stream (who accepted, through which invite, `live` or `ended`), for single-use and open-link invites. On a group
  account, members read it with `events.get`: this is the roster of an open link. Written by the platform only
  (`cmc-protected-event-write`). Relationships accepted before this release have no record.
- Content: `counterparty { username, host }`, `scopeStreamId`, `appCode`, `inviteEventId`, `mode` (`single-use`,
  `open-link` or null), `membership` (true on a member's account for its group), `features`, `state`, `acceptedAt`,
  and when ended `endedAt` and `endedBy` (`self`, `counterparty`, `unknown`). No endpoint, token or access id. One
  record per (scope, counterparty): a later accept by the same account marks it `live` again. A client create is
  refused for every token, an update or a delete for app and shared accesses; the owner's personal token may delete
  it, and its updates keep the stored content. The event type is in the event-types catalogue 1.5.0, which this
  release bundles (with `from` and `sentBy` on `message/chat-cmc`).

## 2.0.0-rc.96 - 2026-12-01

### Security: a refused consent revoke could be carried out later by the retry loop

- **Severity: medium (authorization bypass, integrity and availability; no data read).** A `consent/revoke-cmc`
  written by an access that may not delete the relationship access it names was stored, answered `pending`, and
  failed afterwards with `cmc-revoke-forbidden`. That failure was treated as retryable, and the retry loop
  (`cmc.retryLoop.enabled`, on by default) replayed the trigger without the writer's access, so the permission check
  was skipped and the revoke went through about a minute later. Any app or shared token able to write on a
  `:_cmc:apps:*` stream could thereby end any consent relationship or group membership of the account by access id.
- **Fixed:** the revoke is now refused at write, before anything is stored: `403 forbidden`,
  `error.data = { id: 'cmc-revoke-forbidden', accessId }`, when its `content.accessId` names a relationship access
  the writer may not delete (the `accesses.delete` rule: a personal token may delete any, an app token only the
  shared accesses it created, an access itself unless `selfRevoke` is forbidden). `cmc-revoke-forbidden` is no longer
  retried, and a replayed revoke is judged against the access that wrote it (named by its `createdBy`), refused when
  that access no longer exists or has expired.
- **Behaviour change for apps:** an app token revoking a relationship access the plugin created itself (the
  back-channel on the accepting side, a membership seen from the member's side) now gets the 403 at write instead of
  a `201` whose trigger later failed (or, on a core with the retry loop, later succeeded). Such a revoke needs a
  personal token. Revokes by a personal token, and self-revokes, are unchanged.
- **Operator action:** nothing to change; check for past use. Triggers already queued with this failure are refused
  when replayed (unless their writer may delete the access). To find revokes carried out before this release: on each
  account, the retry records (type `cmc-internal/retry-cmc`, stream `:_cmc:_internal:retries`, read with the storage
  tools, not the API) whose `originalType` is `consent/revoke-cmc`, whose `lastFailureReason` was
  `cmc-revoke-forbidden` and whose `status` is `succeeded` (as long as they are kept); or the `consent/revoke-cmc` triggers that ended
  `completed` while their `createdBy` names an app or shared access that did not create the access they deleted
  (the access's deletion record keeps its `createdBy`). A relationship or membership ended this way stays ended:
  the parties re-establish it (a new invite or membership request).

### Accesses: a `create-only` access may create `create-only` accesses

- An app access holding `create-only` on a stream can now create a shared access with `create-only` (or `none`) on
  that stream. Before, an app access could create no access at all on a stream it held at `create-only`. Asking
  `read`, `contribute` or `manage` there is still refused (`403 forbidden`): a created access may hold no capability
  its creator lacks on a stream (`create-only` writes without reading). Other parents are unaffected.
- Group accounts: a member access asked through a grant that offers a stream at `create-only` can now be minted.
  Without `permissions`, `consent/member-access-cmc` now asks each offered stream at `read` where the offer reads
  it, at `create-only` where it offers only that, and skips the offer's `none` entries (before: every offered stream
  at `read`, which a `create-only` or `none` entry made fail with `cmc-member-access-permissions-not-subset`).

### OAuth review: an administrator no longer reviews its own account's applications

- The review acts of `/system/admin/oauth` (`approve`, `unvalidate`, `resume`, `submission/approve`,
  `submission/reject`) and the publisher decisions (`PUT /system/admin/oauth/publishers/:userId`) are refused to an
  administrator session whose account owns the client or is the publisher, or is an active delegate of that
  account: `403 review-conflict-of-interest`, `data: { clientId | publisherUserId, reason }`, `reason` one of
  `own-account`, `delegate-of-owner`, `delegation-unverified` (a delegation record without the delegate's account
  id that the deciding core cannot tell apart from the administrator, a list of delegation records too long to read
  whole, or a developer's client naming no owner). Nothing is written; the refusal is recorded in the platform
  trail like other refused acts, its target naming the reason (`conflict`). `suspend` stays open to such an administrator (it
  only stops the client); lifting it (`resume`) is not. The admin key holds no account and is not concerned.
- **Behaviour change, needs the portal:** for an administrator session these acts are now served by **the owner's
  home core only** (the delegation records live in the owner's account), like `submission`. Any other core answers
  `421 not-home-core` with `data.check: 'review-conflict'`: send the request to the owner's home core. Before, they
  were served on every core. The administration portal must route them to that core before a core with this
  change is deployed (platform portal 0.4.0, the default entry of this release, does it). A lookup that fails answers
  `503 review-conflict-unavailable` (`data.check: 'review-conflict'`, nothing done: retry); it is never read as "no
  relationship". The admin key and `suspend` stay valid on every core.

### Administration: full account erasure from an administrator session (`users:erase`)

- New route `POST /system/admin/users/erase { username, userId?, dryRun? }`: erases an account for good (GDPR Art. 17
  handled by the operator) with the same erasure as `DELETE /users/:username` with the admin key (relationship
  teardown, the erasure record resumed when it stops midway, the erasure ledger row with trigger `admin`). Until
  now an administrator session reached only the registry-only `DELETE /system/users/:username?onlyReg=true`; a
  full erasure needed the admin key, which `auth.adminAccessKeyScope: break-glass` takes away.
- New administrator permission `users:erase`, held by the `owner` role only (a public name, added to the
  catalogue). It is not a platform-only write: an owner grant scoped to a core, or a local owner grant, gives it on
  that core, for accounts that hold no administrator role; `admin.localPolicy.requireLocalScope: [users:erase]`
  keeps it from replicated grants. Sessions of owners now list it among their permissions.
- The account of an administrator (an active role grant) is erased only by a subject holding `roles:grant` (a
  platform owner) or the admin key; anyone else gets 400 `invalid-operation`, `data.id: administrator-account`.
  The erasure revokes its roles, recorded as `result.rolesRevoked` (role and scope).
- Always a recent second factor for a session (403 `forbidden`, `data.stepUp: true`), whatever the role. The
  admin key in full scope reaches the route; under `break-glass` it does not (404); `admin.lockdown` with the
  `users` capability not editable refuses it (403 `admin-lockdown-capability`), key included; `user-account.delete`
  without `adminToken` refuses it (403, `data.setting: user-account.delete`).
- Served by the account's home core only: another core answers 400 `invalid-operation` with `data.homeCoreUrl`.
  Unknown account: 404 `unknown-resource`.
- The deletion guards run strict and fail closed: an objection (400 `invalid-operation` with the guard's `data`,
  e.g. `id: last-owner`, and `guard`), a guard that fails, and a guard that cannot decide (the account controls
  an account on a core that does not answer: `data.unavailable: true`, `uncheckedRelationships`) refuse it,
  whoever the subject. No override on this route; the admin key keeps its override on `DELETE /users/:username`,
  unchanged.
- `userId` (optional): the id a dry run answered; when the name resolves to another account by then, 400
  `invalid-operation`, `data.id: account-changed`.
- `dryRun: true` runs every check (an erasure already in progress included) and erases nothing. Answers:
  `{ erasure: { userId, username, dryRun, roleGrants } }` (the canonical name, the active role grants), plus
  `userDeletion: { username }` once erased.
- Recorded in the platform trail (method id `system.users.erase`, in the `admin-acts` group), done or refused by
  its method (second factor, setting, home core, unknown account, administrator account, guard, parameters), by
  the account's id and the keyed hash of its name, never the name; once done, also in the acting administrator's
  own trail. The gate's 404 and the lockdown's 403 come first and are not recorded, as on every administration
  route.
- Account deletion guards (all paths): a guard that fails and is checked fail-closed (the auto-deletion sweep, this
  route) answers `the deletion check "<guard>" could not be done (see the server log)`, without the error text.
- `DELETE /system/users/:username` without `onlyReg=true` names the new route in its refusal message (same id and
  status). `DELETE /users/:username` is unchanged.

### Administration follow-ups: trail reads recorded, erasure ledger key distributed, stored scope templates checked per core, breach-scope trail section, SMTP timeouts

- **Reads of the platform trail are recorded** in that trail, as `system.audit.read`: the first read
  (`GET /system/admin/audit`) of an administrator session (or of the admin key, the setup session) with a given
  filter set (`methodId`, `subject`, `target`, `targetUsername`) in an hour on that core; paging and refreshing add
  nothing. The record holds who read (as every administration record), the filters and the time range of that read,
  never the results. A filter naming an account is recorded by the account id when it is an account of this core
  (also as the record's `target`, so `?methodId=system.audit.read&target=<id>` lists who read about it), any other
  `target` value by its keyed hash (`targetHash`), a `targetUsername` by its keyed hash (`usernameHash`,
  `hashKeyId`), never in clear. `system.audit.get` itself stays unrecorded; a refused read is not recorded.
- **Erasure ledger key** (`accountErasure.ledger.hmacKey`): the install wizard now generates it on the first core (a
  single core or a new platform), whatever the secrets answer, and the join bundle carries it to the cores that join
  later (bundle **version 5**: issue and consume it with this release or a later one; an earlier release refuses it
  rather than derive another key). Existing platforms keep what they have: nothing is written at upgrade, and
  `check-config`'s warning stays on a core where the key is missing. INSTALL documents what a key change does to the
  ledger rows (kept and listed, no longer matched by id or name) and to the trail's name hashes.
- **Error log, administration requests** (`/system/*`, `/reg/admin/*`): the summary of the request body no longer
  carries `username`; these paths are treated as administration requests even when the gate refused the call (the
  error message's quoted values and the error data's values were already left out for an authenticated
  administrator). User-facing routes keep the field.
- **Platform store, `oauth.clientRegistration.levels.<level>.scopeTemplate`**: a stored template that a core's OAuth
  extension refuses is no longer loaded on that core, which keeps its files' template. Before, every client of the
  level was then refused at `/oauth2/authorize` (`invalid_scope`), with no line at write or load time. The
  platform configuration routes show such a row with `source: local` and `notApplied` (the grammar's refusal), the
  core logs `[platform-config-not-applicable]` once. A core without an OAuth extension loads the row as before.
- **Platform store rows**: the `updatedBy` of a row is answered in its documented shape only (`kind`, `coreId`,
  optional `userId`); a row stored with another shape reads as `{ kind: 'cli', coreId: 'unknown' }`.
- **Registration**: `platform-trail` (the id the core gives its administration trail) is refused as a new username,
  as the other reserved names are. An existing account of that name keeps working and restores.
- **In-process mail** (`services.email.method: in-process`): each wait of the SMTP transport (connection, greeting,
  silence afterwards) now ends after 30 s unless `services.email.smtp` sets `connectionTimeout`, `greetingTimeout`
  or `socketTimeout` itself. Before, a relay that stopped answering could hold the send for up to 10 minutes.
- **`bin/breach-scope.js`**, section "Administration acts on the account": the report no longer gives the
  administrators' account ids (who acted is shown by role and scope; `--with-admin-ids` adds the ids, and
  `administratorIds: shown | withheld` says which); each record says whether it names the account as the one acted
  on or as a delegate (`as: account | delegate`); records of the window that name an account by a name hash made
  with an earlier key are counted (`otherKeyRecords`), as a search by name cannot match them.
- **INSTALL**: a section on invitation tokens (when registration falls back to `invitationTokens`, why it must be the
  same on every core, the per-core id of a seeded token); the lockdown section says that locking `users` or
  `delegation` also refuses the calls other cores make for those writes, and that a `platformConfig.readonly` key
  unknown to a release stops that release at boot (also in the `gitops` profile header).

### OAuth review over HTTP: client list filters and total, metadata-document clients by their key

- **`GET /system/admin/oauth/clients`** takes three more filters: `level` (`nonValidated`, `publisherValidated`,
  `appValidated`: the level the client has now), `region` (a region key: the clients whose `regions` list it; `-`:
  the clients listing none) and `owner` (an account id: the developer clients it owns). They combine with `queue`,
  `pending`, `origin`, `status`, `limit` and `skip`; a malformed value answers `400`. The answer gains `total`: the
  number of clients every filter keeps, before `skip` / `limit`. Filters and `total` apply after the region rule:
  a reviewer scoped to a region neither sees nor counts a client out of its reach.
- **Metadata-document clients**: their line in the list now also carries `metadataUrl` (the client's id on the
  wire); `clientId` stays the row key `url~<40 hex>`, the id every `/system/admin/oauth/clients/:clientId` route
  takes (read, suspend, resume). Their URL is not an address there (`404`).
- **Developer terms accepted by a delegate**: the `oauth-publisher/agreement` event written in the publisher
  account names the delegate `delegate:<relationship id>`, as the platform rows do, instead of
  `delegate:<username>`. Events written before keep their content.

### Administration routes: answers an administrator session can use, bounded invitations, the portal's query kept from Pages

- **Another core's account or external id, asked by an administrator session**
  (`POST /system/admin/ext-id/release`, `POST /system/admin/auto-deletion/clear`): the answer is now
  `400 invalid-operation` with `data.homeCoreUrl` (the core to ask), as `GET /system/admin/roles/by-username/:username`
  already answered. A browser following the former `307` to another origin drops the session's `Authorization`
  header, and with `redirect: manual` the body cannot be read. The admin key still gets the `307` with
  `Location` and `{ server }`.
- **External id nobody holds**: the `404 unknown-resource` of `POST /system/admin/ext-id/release` and of
  `POST /reg/ext-id/cores` carries `data.id: 'unknown-external-id'`, so a client no longer matches the message text.
  The message is unchanged; for the lookup, an unknown namespace and an unclaimed id still answer the same 404.
- **`POST /system/admin/certs/force-renew`** (changed while 2.0 is a release candidate): its refusals are Pryv
  errors: `400 invalid-operation` (not the renewer core, Let's Encrypt not enabled, an ACME failure; the reason in
  `message`) instead of `{ ok: false, error: '<text>' }`, and `400 invalid-parameters-format` for a `hostname` that
  is not a string instead of `{ error: '<text>' }`. The success answer is unchanged. The platform trail keeps one
  record per refusal, with its subject and host name.
- **Invitation tokens** (`POST /system/admin/invitations`): at most 10 000 rows are stored, consumed ones included
  (every registration reads them all); a creation past it answers `409 invitations-limit` with
  `data: { limit, stored }`. A `description` holding a control character (C0, DEL, C1) or a bidirectional control
  (U+202A to U+202E, U+2066 to U+2069) is refused with `400 invalid-parameters-format`. The admin-key route
  `/reg/admin/invitations` is unchanged.
- **Hosted sites**: a proxy site takes `forwardQuery` (default `true`). Set to `false`, the upstream gets the path
  alone, so the page's query (a portal section, list filters, a searched name) stays out of the upstream's logs.
  `bin/init.js` writes `forwardQuery: false` for the administration portal proxied from GitHub Pages; an existing
  install adds the line to its `hostedSites.<portal site>` entry by hand. Request headers sent upstream are still
  the allow-list (no `Referer`, no cookie, no `Authorization`).

### Delegation: failure answers without their internal detail; a delegate publishing for a group account documented

- The `delegation-delivery-failed` (503) and `delegation-creation-failed` (502) answers of the delegation methods
  no longer carry `data.cause` (the internal error message); the detail is in the core's log. A 503 for a peer
  that answered with an error status still carries `data.peerStatus`.
- `docs/oauth2.md` § 3e "Acting for a publisher account as its delegate": the two delegation routes a delegate uses
  to obtain its token on a publisher account, what the token is (owner-equivalent, shared by the delegate's
  clients, never to be logged out by one of them), the `access-info` shape to check, the errors (404, 410, 503).
  No API change.

### Portal: platform portal 0.4.0

- The default portal entry serves the published platform portal 0.4.0
  (https://pryv.github.io/app-web-platform-portal/0.4.0/): it sends the OAuth review acts to the home core of the
  account they are about (see "OAuth review" above), offers the account erasure of `users:erase`, uses the client
  list filters and `total`, and lets a delegate act for a publisher account in the developer space.

## 2.0.0-rc.95 - 2026-12-01

### Security fixes

- **Administrator routes refuse a delegate token** (affects 2.0.0-rc.91 to rc.94): `POST /system/admin/session`,
  `POST /system/admin/session/renew`, `POST /system/admin/session/step-up`, `POST /system/admin/roles/claim` and
  `POST /system/setup/first-admin` take only a personal token from a sign-in of the account itself. A delegate
  token (account delegation, `clientData.delegation.kind: delegate-pat`) is personal too and was accepted. So an
  accepted delegate of an account holding an administrator grant (or able to claim one) could open or renew that
  account's administrator session, with its permissions except the step-up-gated ones (granting or revoking roles,
  minting claim codes, deleting accounts: the session it opened had no recent second factor and a step-up with
  the delegate token was refused), claim a role for it or make it the first administrator. Where administrators'
  second factor is required, opening a session, claiming and first administrator were refused (403
  `mfaRequired`, which told that the account held a grant); renewing was not. A delegate token now answers 404 on
  these routes, as a wrong token does, whatever the account's grants and the second-factor setting.
- **No administration while delegated** (new rule): an account that has a delegate (the controlled side of a
  delegation relationship: a pending request, an active or a stale relationship, until it is detached) opens,
  renews or steps up no administrator session, claims no role and does not become the first administrator: with
  its own sign-in these routes answer 400 `invalid-operation`, `data.id: account-has-delegate` (detach the
  delegates, or cancel the request, first). `PUT /system/admin/roles/:userId` refuses such an account the same
  way, and `POST /<username>/delegations/attach-request` by an account holding an active administrator grant
  answers 400 `invalid-operation`, `data.id: account-holds-admin-role`. A delegate can reach a sign-in of the
  account it acts for (an email change, then a password reset), so an account with a delegate is never an
  administrator.
- **A renewed delegate token works** (affects 2.0.0-rc.93 and rc.94): once the session behind a delegate token had
  ended (a logout with that token by any of the delegate's clients, or the session's idle expiry),
  `POST /<delegate>/delegations/controlled/<account>/token` answered 200 with a new `token` that every route
  refused (`invalid-access-token`), and an `apiEndpoint` still carrying the old token, on every later call until
  the account detached and attached the delegate again. It now answers a token that works, on the same delegate
  access, and the `apiEndpoint` always carries the answered token. The old token stays refused. Two of the
  delegate's clients asking at once both get the same live token (before, the second could replace the token
  just given to the first).
- **A role is granted to an existing account only** (affects 2.0.0-rc.92 to rc.94): `PUT /system/admin/roles/:userId`
  wrote a grant for any well-formed id, `undefined` included, which `GET /system/admin/roles` then listed as a
  standing grant of no account (`username: null`). It now answers 404 `unknown-resource` and writes nothing when
  the id is no account of the core answering it. An account id is known on its home core only: on a multi-core
  platform, send the grant to the account's home core (the by-username read names it). `bin/admin.js roles grant`
  refuses the same way. A row written before this fix is still revoked with `DELETE` (or `roles revoke`).

### Portal: platform portal 0.3.1

- The default portal entry serves the published platform portal 0.3.1
  (https://pryv.github.io/app-web-platform-portal/0.3.1/): its role grant form sends the grant to the core that
  holds the account (the core answering the account lookup), as the role grant rule above requires on a
  multi-core platform.

## 2.0.0-rc.94 - 2026-12-01

### Access requests: optional `requesterDisplay` (name, logo, purpose), shown as self-declared

- `POST /reg/access` accepts an optional `requesterDisplay: { name, logoUri?, purpose? }`: the name, logo and one
  purpose line the app declares for itself. `name` (required in the object) is a text of 1 to 64 UTF-16 code
  units once trimmed and NFC-normalised (most characters count one, emoji two), with at least one letter or digit
  of any script, or a map of such texts by language code (at most 32); `purpose` the same with 140 code units and
  no letter requirement. Refused characters, anywhere in the text as sent: control, format, private-use,
  surrogate, unassigned, line and paragraph separator (newline, zero-width, bidi overrides, soft hyphen, tag
  characters, ...), and the marks and letters that render as nothing (variation selectors, Hangul fillers,
  Braille blank, ...). The emoji presentation selector U+FE0F is refused only at the start of a text or right
  after a letter or digit, so emoji presentation sequences stay valid. Zero-width joiner and non-joiner are
  refused on purpose, at the cost of some Persian and Indic spellings and of emoji ZWJ sequences. Ordinary and
  no-break spaces are accepted. Texts are stored trimmed and NFC-normalised; unknown keys inside the object are
  ignored; `null` is "not sent".
- A malformed value (wrong shape, too long, a refused character, a name without a letter or digit, a `logoUri`
  that is not https or carries user information or a fragment) is refused with `400 invalid-parameters`; the
  message names the key, never the value.
- A logo is kept only when its host (`host`, or `host:port`) is listed in the new per-core `access:logoHosts`
  (default `[]`: no declared logo is served): the user's browser fetches it from there. It is stored and served in
  its canonical URL form (as the URL parser writes it, at most 2048 characters), so what was checked is what is
  served. A logo on another host is dropped and the request still succeeds. A `logoHosts` entry that cannot match
  a URL host (a scheme, a path, port 443, a trailing dot, an international name not in its `xn--` form), or a
  value that is not a list, gets a boot warning.
- The 201 answer echoes `requesterDisplay` in its stored form when kept (the app's detection signal); the
  `NEED_SIGNIN` poll carries it for the auth page. It is absent from `ACCEPTED`, `REFUSED` and `ERROR` polls, it
  is not copied to the created access, and the outcome post cannot set or change it.
- Nothing proves who sent an access request, so the auth page shows these as a claim of the app, next to its
  `requestingAppId`. New per-core `access:requesterDisplay`: `declared` (default) keeps and serves them; `off`
  accepts and ignores them (no echo, nothing stored; a malformed value is still refused). Unset reads as
  `declared`; any other value counts as `off`, with a boot warning.

### Portal: platform portal 0.3.0

- The default portal entry serves the published platform portal 0.3.0
  (https://pryv.github.io/app-web-platform-portal/0.3.0/).

### Mail and streams: subjects in plain text, bounded HTTP sends, no orphan streams

- **Mail subjects** (`services.email.method: in-process`): a subject interpolating free text (an app name, a reason)
  read with HTML entities in the mail client (`Tom &amp; Co`). It now reads as given (`Tom & Co`); a line break in an
  interpolated value becomes a space and never starts another header. The HTML body is unchanged (still escaped).
  Mandrill and the mail microservice render their own subjects and are not affected.
- **Mandrill and mail microservice** (`method: mandrill` / `microservice`): a send now waits at most 30 s for the
  service's answer. Past it the send fails like any delivery failure (the same generic client error, logged with
  "No answer within 30000 ms"); before, a service that never answered held the send indefinitely.
- **Streams created by the server**: the streams the core creates on its own (CMC app scopes and anchors, decision
  notices, the e-mail container, delegation and shared-secret parents) are refused under a parent that does not
  exist, with the `400 unknown-referenced-resource` (`data.parentId`) `streams.create` already gave. Such a stream
  was stored but never returned by any read. Each of these features already logs and skips (or reports) a refused
  create; `streams.create` itself is unchanged.

### Consent relationships: the peer credentials leave `clientData` (BREAKING on paper); webhook secrets and delegation records sealed at rest

- **BREAKING (no published reader known):** on a consent (CMC) relationship access,
  `clientData.cmc.counterparty.apiEndpoint` and `clientData.cmc.backChannelApiEndpoint` no longer carry the
  other account's token, for any caller, the account owner and the managing app included: they name the endpoint
  (scheme, host, path) without its user part. The token-bearing URLs the core calls the other account with are
  now a server-only property of the access: stored as one value sealed with the access-token protection (bound to
  the account and to the access row holding it: a value copied to another access does not open there), never
  returned by any API result, not covered by the access integrity, dropped when the access is deleted (with its
  history rows). `lib-js` reads only identity and features from `clientData.cmc`; the requester's app still gets
  the data-grant endpoint, token included, from the accept in its `:_cmc:inbox` (unchanged). An app that read the
  token from `clientData.cmc` must take it from there instead.
- **Integrity:** the integrity of every relationship access (and of its history rows) is recomputed once, in
  place, without changing `modified`. Afterwards it verifies on the object any caller receives, a delegate and an
  access reading itself included.
- **App-written `clientData`** is stored and returned as given: the core seals only what it wrote itself. A URL
  user part there is still removed on output for the callers shown no credentials.
- **Webhook signing secrets** are stored sealed (bound to the account) instead of in clear. Nothing changes for
  clients: `webhooks.create` and `webhooks.rotateSecret` return the secret as before. A stored secret that does
  not open (a damaged value, a database copied under another key) makes the webhook read `inactive`, unsigned
  (`signed: false`), and logs one error line: it makes no call at all. `webhooks.update` with `state: 'active'` is
  refused for it (`invalid-operation`, "rotate it") and `webhooks.test` answers as a failed call.
  `webhooks.rotateSecret` makes it usable again. An activation (`state: 'active'`) now reloads the running webhook
  from storage; other updates no longer send the activation message.
- **Delegation records:** the credentials the account-delegation records keep (the notify endpoint on the
  controlled account's record, the control endpoint and, during an invite, the invite capability URL on the
  delegate's record) are stored sealed under the same key, bound to the account, the record and the field. Nothing
  changes in the API (no result ever returned them). A record written by an earlier release is sealed at its first
  read; run `node bin/access-tokens.js seal-records` once after the upgrade for the others (it may run with the
  core started), then check `status` (`delegationRecords`). A value that no longer opens (tampered, or under a
  key not re-keyed) reads absent and makes that delegation unusable until it is made again (detach and attach,
  or cancel and invite again); nothing fails at start.
- **Conversion:** existing rows are converted by the migrations of this release (PostgreSQL: column
  `accesses.peer_endpoints`, and an index empty in steady state for the start probe) or by the start-up walk
  (SQLite: walk marker `v4`), and again at any start that finds access tokens in clear (after a run of an earlier
  image). `node bin/access-tokens.js status` reports `accessPeerEndpoints` (with `notOpening`: values under the
  configured key that do not open bound to their access, copied or tampered), `webhookSecrets` and
  `delegationRecords` (it reads every account's delegation records: slower on a large core); `rekey` re-seals
  them and lists the values that do not open under their previous key (exit code 2).
- **Rollback to the previous release:** run `node bin/access-tokens.js unprotect --yes` first, as for the access
  tokens: it writes the peer endpoints back into `clientData.cmc` (their integrity re-hashed), the webhook
  secrets and the delegation records' credentials back in clear. Without it the previous release cannot call the
  peers, every webhook receiver refuses its signatures, and delegated logins fail (the records' credentials read as
  sealed strings). A delegation record `unprotect` cannot process is listed and the tool exits with code 2; the
  rest of the rollback still runs.
- **Still in clear at rest (residuals):** the payload of a shared secret (`sharedSecrets`, including the sign-in
  hand-off) until it is retrieved or expires; the accept mirrored to the requester's `:_cmc:inbox`
  (`grantedAccess.apiEndpoint`, delivered to the requester's app by contract); the invite's `capabilityUrl` on the
  request event (the account's own capability, read back by its app); on a core with
  `versioning.forceKeepHistory`, the history versions of delegation records written before the upgrade (reported
  by `status` as `historyClear`, not rewritten), and the deletion records of delegation records deleted before the
  upgrade and kept whole by `versioning.deletionMode: keep-everything` (not counted by `status`; the tokens behind
  them were revoked at the detach). Dumps and backups taken before the upgrade, and an unencrypted
  backup taken after it, still hold these values; free database pages hold them until vacuum.
- **What the binding leaves:** the access integrity does not cover the sealed peer endpoints; with write access
  to the database, an older value of the same access (same relationship, same peer) can be put back.
- **Backups and delegation records:** a backup holds the delegation records' credentials sealed (events are
  exported as stored, ids kept). Restored on the same core, or on one with the same key, under the same account
  id, they open; a restore that remaps the account id leaves them unreadable (each delegation is made again);
  restored under another key they need
  `node bin/access-tokens.js rekey --previous-key-file <file>` with the key of the source core, else each
  delegation is made again.
- **Backups:** a backup taken by this release cannot be restored on an earlier one (its accesses carry the peer
  endpoints as a separate property and `clientData.cmc` without the tokens).

### CMC retry queue: credentials stored sealed; expired shared secrets scrubbed

- **CMC retry queue.** A record waiting in an account's CMC retry queue holds credentials: a counterparty's
  endpoint with its token, this account's own back-channel endpoint, an invite's capability URL. They are now
  stored sealed under the core's token key (`auth.accessTokensKey`, else `auth.adminAccessKey`, the key of the
  access tokens), and a record that ends (delivered, settled, failed for good, retired) keeps no credential URL: a
  trigger record that failed for good, kept 30 days, no longer keeps the capability URL. Records written by an
  earlier release are processed as they are and sealed at their next write, and an ended record an earlier
  release kept with a credential in clear is scrubbed at the first pass of the loop. With the retry loop off
  (`cmc.retryLoop.enabled: false`, or `cmc.retryLoop.startScheduler: false` with no loop elsewhere) nothing
  rewrites the queue: records of an earlier release keep their clear credentials until a loop runs. No API change.
- **Pending records are retired unsent if the key changes, or after a rollback.** A pending record whose stored
  credential does not open (the key was changed, the core ran an earlier release and came back, a backup restored
  on another core) is retired as `failed-permanent`, reason `cmc-retry-credential-unreadable`, and logged; the
  counterparty never gets that notice. `bin/access-tokens.js rekey` and `unprotect` do not rewrite these records.
  An earlier release reading a sealed record cannot call the sealed endpoint: the attempt fails and is logged.
  Every text of a pending record that carries a URL user part is sealed, the user's own content included: an
  earlier release that re-dispatches a pending chat trigger whose message quotes such a URL (or a text starting
  with `sealed:`) sends the sealed text to the counterparty in place of the user's words. The loss is bounded to
  the records pending at that moment (at most about 30 h old): **roll back, or change the key, when the queue is
  quiet** when that matters.
- **Expired shared secrets.** A shared secret nobody retrieves before its `ttl` no longer keeps its payload at
  rest. After each pass of the account auto-deletion sweep (every `account.autoDeletion.sweepIntervalMs`, 6 h by
  default, whatever `account.autoDeletion.enabled` says) the core moves every pending item past its expiry to
  `discarded` (info `expired`), as a retrieval of it would, dropping the secret and the signature value (at most
  1000 items per pass, the rest at the next one). A status read of such an item reports `expired: true`, like a
  status read of a pending item past its expiry. Nothing to configure.
- **Shared secrets: an events read no longer returns the payload (fixed in this release).** `events.get` and
  `events.getOne` (with `includeHistory` too), and the `events.delete` that discards a pending item, now return a
  shared-secret item without `content.secret`, without the signature `value` and without `content.keyHash`, for
  every reader, personal tokens included. Before, the account's personal token and the access that created an
  item could read a pending item's secret and passphrase through these calls without consuming it. Status,
  history, title, `onConsumed`, the signature type, ids, time and duration stay readable. The item comes without
  `integrity` (its structure is modified, as for other reads that change an event; the stored one covers the
  withheld fields). An `events.get` whose streams can reach shared-secret items (a substream or the namespace root
  named; `*` never reaches them) may carry `content` conditions on `status`, `title`, `statusHistory`,
  `onConsumed` and `signature.type` only: any other condition is refused (`invalid-operation`, data id
  `shared-secret-content-query`), so that no condition can test the withheld values; the same rule applies to the
  scopes of socket.io subscriptions and webhooks, and the scoped notification of a deleted item carries the
  redacted form. `sharedSecrets.retrieve` is then the only way to the secret, once. An operator backup
  (`bin/backup.js`) still holds the payload of pending items, like the rest of the account's data.

### OAuth: applications registered by developers (developer API)

- **Developer API** (`oauth.clientRegistration.mode: delegated`): accounts register their own OAuth applications.
  New account methods and routes, usable with a personal token or a delegate's token only (app and shared tokens,
  a group membership included, answer 403); every method answers `451 unavailable-method` while the mode is
  `curated`:
  - `oauthApps.list` (`GET /<username>/oauth-apps`), `oauthApps.get` (`GET .../oauth-apps/<clientId>`)
  - `oauthApps.create` (`POST .../oauth-apps`, `201 { app, clientSecret? }`)
  - `oauthApps.submit` (`POST .../<clientId>/submit { draftEventId, draftModified, requestReview? }`)
  - `oauthApps.withdraw` (`POST .../withdraw`), `oauthApps.delete` (`DELETE .../<clientId>`)
  - `oauthApps.rotateSecret` (`POST .../rotate-secret { keepPreviousSeconds? }`)
  - `oauthApps.setTesters` (`PUT .../testers { testers: [username] }`)
  - `oauthPublisher.get` (`GET /<username>/oauth-publisher`), `oauthPublisher.request`
    (`POST .../request { displayName?, termsVersion? }`)
- `oauthPublisher.get` and `oauthPublisher.request` answer `audiences`: the entries of
  `oauth.clientRegistration.audiences` an application may list, as configured (`[]` when empty or invalid).
- A client is a registry client of origin `developer`; its secret is answered once and only its hash is stored.
  Redirect URIs must be web addresses: https, or plain http on a loopback host, no fragment, no user information,
  no duplicate, at most 2048 characters (`javascript:`, `data:`, `file:` and private-use schemes are refused).
- Audiences must be entries of the new platform setting `oauth.clientRegistration.audiences` (absolute https URLs,
  or the per-account `https://{username}.<host>/...` form). **Default empty: no developer application can be
  registered until the operator lists them**; the boot warns in mode `delegated` while the list is empty.
- Drafts are plain events (`oauth-app/draft`) on the app's stream `:_cmc:apps:pryv-platform-portal:<clientId>`,
  read only when the owner or a delegate submits them: `draftModified` must equal the event's `modified`, else
  `409 draft-changed`. An applied submit adds a `developer-submit` entry (who, the reviewed fields changed) to the
  client's `statusLog`. Each act in the account's trail names its target (`query.clientId`, and `draftEventId` for
  submit).
- Limits: `oauth.clientRegistration.limits` (applications held, creations a day), 10 secret rotations a day per
  client, 10 row-changing publisher requests a day. All answer 429 with `Retry-After`, `data.id` being
  `too-many-apps`, `too-many-creations`, `too-many-rotations` or `too-many-requests`. Developer terms come from
  `oauth.developerTerms`.
- Errors: `publisher-suspended`, `publisher-not-validated`, `developer-terms-not-accepted`,
  `developer-terms-version-mismatch`, `invalid-registration`, `invalid-draft`, `unknown-draft`, `draft-changed`,
  `unknown-testers`, `not-applicable`, `publisher-name-locked`, `publisher-row-unreadable`, `concurrent-update`
  (409). See `docs/oauth2.md` § 3e.
- **Testers**: under a level policy `consent: testers`, the consent admits the client's owner and the usernames its
  owner listed (lower-cased) on every core. A username change moves the name in every list;
  `account.changeUsername` `warnings` gains the step `oauth-testers`.
- **`system.publishers.set`** accepts `ifUpdatedAt` (`409 stale-resource` when the row changed since it was read).
  **Possibly breaking for review tools:** validating a publisher row that is `none` or `pending` now requires
  `displayName` (the name validated) or `ifUpdatedAt` (else 400), since the account itself writes that row. The
  audit `diff` records the name before and after.
- **Publisher rows** keep `agreement: { version, acceptedAt }` (the developer terms accepted) through reviewers'
  decisions. `oauthPublisher.request` sets `pending` or keeps `validated`, and writes nothing when nothing changes;
  the row's log keeps at most 10 of the account's own requests, never pushing reviewers' decisions out.
- **App review digest version 2** covers the client's `regions`. Reviews of version 1 keep standing, compared with
  their own field list; `validate` and `approve` now record version 2.
- **Access usage classes**: `oauthApps.submit` and `oauthApps.withdraw` count as writes (`submit` and `withdraw`
  join the write verbs).
- **Metadata-document clients**: a `redirect_uris` entry carrying user information (`https://user:pw@host/cb`) now
  makes the document invalid.
- `GET /system/portal/settings` answers `developer: { registration: 'curated' | 'delegated', whoMayRegister }`
  (additive).
- A submit waiting for a reviewer leaves `pending: { digest, submittedAt, by, eventId, eventModified }` on the
  client (`eventModified`: the `modified` of the draft event submitted; the version a review approves).
- A delegate's acts are recorded on the client and publisher rows as `delegate:<relationship id>` (formerly the
  delegate's username and host); the account's own trail and the agreement event still name the delegate.

### OAuth: review of developers' submissions, decision notices

- **Submissions over HTTP** (`/system/admin/oauth`, on the developer account's home core; another core answers
  `421 not-home-core`, after the region rule: a client out of reach answers 404 on every core):
  - `GET .../clients/:clientId/submission` (`oauthClients:read`): `{ client, validation, digest, reviewStands,
    inQueue, submission: { pending, digest, matches, changedSinceSubmit, applied, fields, audiencesOutsideBound,
    diff, candidate } }`. `changedSinceSubmit`: the draft event is no longer the version submitted (its `modified`
    differs from `pending.eventModified`). `audiencesOutsideBound`: audiences of the draft the platform no longer
    offers (`oauth.clientRegistration.audiences`). **Recorded** in the platform trail (`target: { clientId,
    draftEventId }`, no content): it reads the owner's account.
  - `POST .../submission/approve { digest, reason? }` (`oauthClients:review`): applies the submitted draft and
    records the app review on it. `digest` must be `pending.digest`. Refusals: `409 stale-resource` (another
    submission), `409 submission-changed` (the draft is not the version submitted), `409 submission-gone`,
    `409 no-submission` (withdrawn or decided since it was read), `400 invalid-submission` (refused by the
    registration rules, or lists an audience no longer offered: `data.audiences`).
  - `POST .../submission/reject { digest, reason }` (`oauthClients:review`, any core): clears the submission; the
    answer carries `applied: true` when its content was already live (it stays; suspend the client to stop it).
- `GET /system/admin/oauth/clients` takes `pending=true|false`; items show `pending: { digest, submittedAt, by }`;
  the queue includes validated clients waiting with a submission.
- `approve` clears a submission whose content it approves and brings back a client of any kind left under review.
  A row refused by a newer rule answers `400 invalid-operation`, a compare-and-set that keeps losing
  `409 concurrent-update` (both formerly 500).
- `PUT /system/admin/oauth/publishers/:userId` takes `replaceUnreadable`; an unreadable stored row is refused without
  it (`400`, `data.unreadable`); `GET .../publishers/:userId` answers `{ userId, unreadable: true }`, and
  `GET .../publishers` lists such rows that way (without a `status` filter), to a reader at scope `platform`.
- **Decision notices**: a decision about a developer's application, or a change of status of a publisher account
  that entered the developer space itself (accepted the developer terms, asked for a validation, or holds a
  developer client), made on the account's home core, writes `oauth-app/decision` (app stream) or
  `oauth-publisher/decision` (developer space stream) in the account, `{ act, clientId?, status, level?, reason,
  applied?, at }`, and sends one mail (new template `oauth-review-decision`, en and fr; new switch
  `services.email.sendOauthReviewDecision`, default on; its substitutions, listed in `config/default-config.yml`,
  include one flag per act and publisher status so that a template words the decision itself). Never names the
  reviewer. A decision about any other account
  is recorded and writes or mails nothing. Every client act and `system.publishers.set` answer
  `notified: { event, mail }`; the answer waits for the mail a few seconds at most.
- **A decision event is a notice, not the record**: the team may write events of that type on the app stream; a
  genuine notice has `createdBy` and `modifiedBy` both `system`. The state is `oauthApps.get` and the account's
  trail (`oauth.client.reviewed`, `oauth.publisher.reviewed`).
- No stream is created without its parent: an account without `:_cmc:apps` gets no notice event and no developer
  terms agreement event (both logged; the decision and the agreement on the publisher row stand).
- Audit: new method ids `system.oauthClients.getSubmission`, `system.oauthClients.approveSubmission`,
  `system.oauthClients.rejectSubmission` (platform trail).
- CLI: `bin/oauth-client.js reject-submission <clientId> --digest <d> --reason <text>`; `show` prints the
  submission. No approval of a submission from the CLI (it does not read account data).

## 2.0.0-rc.93 - 2026-11-30

### Administration: platform trail and session hardening

- `GET /system/admin/audit`: the `targetUsername` filter now needs the `users:read` permission on this core
  besides `audit:read`; without it the call answers 403 `forbidden` (`data.permission: "users:read"`). Search by
  the account id with `target` instead. The stock roles that hold `audit:read` (owner, auditor) also hold
  `users:read`; the change bites where a local policy withholds `users:read`
  (`admin.localPolicy.requireLocalScope`).
- `POST /system/admin/session`: only the refused requests of an account that holds no administrator grant are
  counted (10 per 15 minutes, then 429 with `Retry-After`). An account with a grant is never counted: refused for
  its second factor or while setup is pending, it always gets that answer (403 `mfaRequired`, 400), then its
  session.
- Request logs no longer print the `targetUsername` and `search` query values, nor the account name in the path
  of the administration reads and acts on an account (`/reg/admin/users/<username>`,
  `/system/user-info/<username>`, `/system/users/<username>[/mfa]`,
  `/system/admin/roles/by-username/<username>`, `/users/<username>`).
- `bin/admin.js`: an act whose platform-trail record the tool cannot write (the trail belongs to another OS user
  or is not writable, e.g. `docker exec` as root) is refused before it is done, with a message naming the fix
  (run as the server's user). `audit tail` takes `--account <userId>` and `--username -` (the name read from the
  standard input, out of the shell history).

### Install wizard: lockdown profile, admin key scope

- `bin/init.js`: `--lockdown-profile=<name>` (answer key `lockdown.profile`) copies a ready-made `admin.lockdown`
  block from `config/lockdown-profiles/` into the written config, under a section naming the profile;
  `--inside-paas` now writes the `dokku` profile unless `--lockdown-profile=none`. An unknown name is refused
  before any prompt.
- `bin/init.js` writes `auth.adminAccessKeyScope`. An interactive run asks "Restrict the admin key to
  break-glass use?", default yes when the administration portal entry is written, no without one. Scripted runs
  (`--non-interactive`, `--config-from`, `--profile`) write `full` unless the answer key
  `auth.adminAccessKeyScope` says `break-glass`, so scripts that provision with the admin key keep working.

### Administration: invitations, observability and DNS records from an administrator session

- Administrator-session routes for operations the portal needs (an administrator session, or the admin key in full
  scope; never under `auth.adminAccessKeyScope: break-glass`):
  - `GET /system/admin/invitations` (`invitations:read`): `{ id, createdAt, createdBy, description, consumed,
    consumedAt, consumedBy? }`. `consumedBy` is answered only with the admin key or a grant at scope `platform`. A
    still unused token seeded from `invitationTokens` is listed under a keyed id (`null` when the core has no key),
    never its SHA-256.
  - `POST /system/admin/invitations` `{ count (1 to 100), description? }` and
    `DELETE /system/admin/invitations/:id` (`invitations:write`, scope `platform` only): the new tokens are answered
    once, with their id. The last stored token cannot be deleted unless `invitationTokens` is `[]` (409
    `invitations-last-token`: registration would fall back to the configuration). `/reg/admin/invitations*`
    unchanged.
  - `GET /system/admin/observability` (`observability:read`) and `PUT /system/admin/observability`
    (`observability:write`, scope `platform`, recent second factor): `enabled`, `endpoint`, `flushIntervalSeconds`,
    `appName`, `logLevel` (`null` removes the stored value). The OTLP headers are never answered (`headersSet`) nor
    accepted (`bin/observability.js set-header`). A new endpoint while headers are stored in the platform store
    needs `clearHeaders: true` (409 `observability-headers-bound`); it is refused while this core's files set
    headers without an endpoint (409 `observability-headers-local`). Another core whose files set headers without an
    endpoint would send them to the new endpoint after its restart: set the endpoint in that core's files too.
    Changes apply at the next restart of each core.
  - `GET /system/admin/dns/records` (`dns:read`), `POST /system/admin/dns/records` `{ subdomain, records }` and
    `DELETE /system/admin/dns/records/:subdomain` (`dns:write`, scope `platform`, recent second factor). A new
    record under a name the platform answers itself (a core id, `reg` / `access` / `mfa` / `lsc`, a hosted-site
    name, a static entry, the OAuth issuer label) is refused, and so is any ACME challenge record
    (`_acme-challenge[.<name>]`), written or deleted (409 `dns-name-reserved`, before any second factor is asked
    for). Use `bin/dns-records.js` or
    `/reg/records` for those. `/reg/records` stays admin-key only and unchanged.
- `invitations:write` is now a platform-only write: a grant scoped to a region, zone, hosting or core, and a local
  grant, no longer give it.
- `portal.customCapabilities`: the platform's own capability names (`x-<name>`, 1 to 40 of a-z 0-9 -, at most 50),
  offered in `GET /system/admin/portal/context` after the built-in ones; an invalid list stops the boot
  (`bin/check-config.js` reports it).
- Telemetry sends no longer follow HTTP redirects: before, a configured endpoint answering 307 could relay the OTLP
  credential headers to another host.

### Platform configuration: registration policy and portal keys, `ifRev`, per-core pins

- Platform configuration (`/system/admin/platform-config`): new keys the platform store can hold:
  `oauth.clientRegistration.mode`, `oauth.clientRegistration.whoMayRegister`,
  `oauth.clientRegistration.levels.<nonValidated|publisherValidated|appValidated>.<consent|scopeTemplate|maxGrants>`
  (capability `oauthClients`: a write needs `oauthClients:write` from a role at scope `platform`, so an owner, plus a
  recent second factor; a grant at a region does not count; applies at once) and `portal.spaces`,
  `portal.modules.disabled`, `portal.modules.order` (applies at once).
- `PUT` (body) and `DELETE` (query) accept `ifRev`: the write is made only while the platform revision is that one,
  else 409 `platform-config-rev-moved` with the current `rev`.
- List and get entries gain `pinnedLocal` and, for a stored value this core does not apply, `notApplied` (why); the
  list gains `configStore: { ignore, localOnly }` (this core's switch). A write of a key this core pins answers 403
  `platform-config-pinned` (removing the row stays possible); a key of another capability than `config` without its
  permission answers 403 with `data.permission`. A row of a key this release does not know is removed with
  `config:write` and a recent second factor.
- `coresBehind` lists the cores whose last record is an older revision: a core that ignores the store or pins a key
  still reads as up to date, ask its own list route to know what it applies.
- `oauth.clientRegistration.mode: delegated` from the platform store does not apply on a core without an OAuth
  extension: that core stays curated and lists the value as not applied.

### Docker image: `PRYV_DATA_OWNERSHIP` skips the data-directory walk at start

Each start of the image walks the data directories (`/app/data`, `/app/var-pryv`, …) to hand to `node` what
it does not own. On a large data directory that walk is one inode read per file and adds directly to every
restart (19 s to about 52 s measured on about 187 000 entries). `PRYV_DATA_OWNERSHIP` chooses how much is
walked: `walk` (default, unchanged), `root-only` (a tree is walked only when its root directory does not belong
to `node`, as on the first start over a volume written by root) or `off`. With `root-only`, a file that a
root `docker exec` leaves deep in a data directory is no longer handed back at the next start: run one-shot
tools with `docker exec -u node …`, or start once with `walk`. See `INSTALL.md` § Container user. Reported in
issue 175.

### Cluster credentials: platform database authentication and signed core-to-core calls (opt-in)

Two opt-in settings close the cluster items planned in `SECURITY-AUDIT.md` section 5. Nothing changes until an
operator sets them; installs created by `bin/init.js` from this release get both.

- **Credentials on the rqlite HTTP API.** With `storages.engines.rqlite.auth.password` set, the core sends
  HTTP basic credentials on every call to its platform database and starts the embedded `rqlited` with an
  authentication file (`-auth`, `-join-as`): a request without the credentials gets `401`, `/readyz` stays
  open, a node without them cannot join. The password must be the same on every core (a follower forwards a
  request, with its credentials, to the leader). `storages.engines.rqlite.auth.enforce: false` sends the
  credentials without requiring them (the first step on a multi-core platform). With `external: true` the core
  only sends them.
- **Signed core-to-core calls.** With `cluster.peerKey` set and `cluster.peerAuth: signed`, the calls one core
  makes to another (`POST /system/delegation/invite`, `POST /system/delegation/create-account`,
  `POST /system/ext-id/holds`) carry a signature bound to the destination, the route, the body and the time,
  instead of the admin key: the key itself is never sent. There is no nonce: a captured call is replayable for
  60 s against the same core. A signed call carrying a query string is refused. The forwarded registration is
  signed with the same key over the sender, the client address, the body and the time (not bound to the
  destination or the route). With `cluster.peerAuth: signed-only` the admin key is refused on those three routes
  and on the forward. A refused signed call is never retried with the admin key. `cluster.peerKey` must differ
  from `auth.adminAccessKey`, `auth.filesReadTokenSecret` and the rqlite password.
- The bootstrap bundle (version 4) carries both secrets to a core added later; a version 3 bundle is still read.
  The `[platform-config-snapshot]` line shows a fingerprint of each secret when set (its hash is unchanged
  otherwise). No API change for clients. `GET /system/admin/config/effective` lists the new keys (secrets
  redacted).
- The embedded `rqlited` reads the password from `<dataDir>.auth.json` (0600), beside the data directory: its
  parent must be writable by the core, and copies of that volume hold the password. A plain `http:`
  `storages.engines.rqlite.url` to another host is warned at boot and by `bin/check-config.js` (the credentials
  would cross the network in clear).

**Operator steps, single core:** set `storages.engines.rqlite.auth.password` to a long random value
(`openssl rand -base64 32`), restart. Setting `cluster.peerKey` and `cluster.peerAuth: signed-only` too is
carried to a core added later.

**Operator steps, multi-core (rolling restarts, no interruption):**

1. Upgrade every core to this release.
2. On every core, set the same two secrets and keep enforcement off, then restart the cores one at a time:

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

3. Compare the `[platform-config-snapshot]` log line of each core: the two new fingerprints must be equal
   everywhere.
4. On every core, remove `enforce: false` and set `cluster.peerAuth: signed`, then restart the cores one at a
   time.
5. Recommended: on every core, set `cluster.peerAuth: signed-only`, then restart the cores one at a time (not in
   the same pass as step 4: a core on `signed-only` refuses the admin key that a core not yet restarted still
   sends).
6. Do not add a core between steps 2 and 5. A core added afterwards receives both secrets in its bootstrap
   bundle, which must be issued and consumed with this release or a later one.

Skipping step 2 on a core makes it fail once another core requires the credentials: its platform reads and
writes are refused (`rqlite refused the credentials`), its core-to-core calls get `404`. Rollback, rotation and
the `curl -u` form of the manual rqlite commands: "Turning on the cluster credentials" in `INSTALL.md`.

### Delegation: how a relationship was made (`origin`)

- Each item of `GET /{username}/delegations/controlled` (`delegations.listControlled`, the accounts a delegate
  manages) and of `GET /{username}/delegations/delegates` (`delegations.listDelegates`, an account's delegates)
  carries a read-only `origin`: `created` when the delegate created the account (`POST .../delegations/controlled`),
  `attached` when the account invited an existing delegate (`POST .../delegations/attach-request`), whatever the
  status. The core sets it when the relationship is made; an `origin` sent by a client is ignored. Relationships made
  before this release are listed with the value of the rule `requestedAt === activatedAt` (`created`), else
  `attached`; an invite made before it gets `attached` stored when it is accepted. (issue 174)

### Account emails: the resend cooldown in `account.get`

- Each entry of `account.emails[]` (`account.get`, and the result of `account.update`) carries
  `verificationCooldownUntil`: the time (seconds since the epoch, like every API timestamp) until which a new
  verification mail for the address is refused (`account.update { emails: { resend } }` answers
  `invalid-operation` with `data.retryAfterSeconds` before it), or `null` when no cooldown is running (never sent,
  last send failed, cooldown over or off, address proved). It is computed at read time from the last send and
  `account.emailVerification.resendCooldownMs`, so a page reloaded during a cooldown can show it. The daily budget
  of distinct addresses (`account-address-limit`) is not reflected.

## 2.0.0-rc.92 - 2026-11-28

### Security: a restore writes a backup's audit records under the restored account

- A restore now writes every audit record of a backup under the account being restored. Before, on the PostgreSQL
  audit engine, a crafted backup could write records into the platform trail or into another account's trail, and
  a restore to another account id wrote them under the source id.

### Platform trail: follow-ups

- Refused administrator session and claim-code requests are no longer stored under the default `admin-acts`
  filter (any account's personal token can make them); naming the ids in the filter keeps them. Refused session
  requests are limited to 10 per 15 minutes per account (429 with `Retry-After`); accepted requests are never
  counted.
- `GET /system/admin/audit` accepts `targetUsername`: the acts on that account, matched by the keyed hash of its
  name. The name is neither stored nor answered; 503 when the core has no hashing key. `bin/admin.js audit tail
  --username <name>` does the same.
- The admin-key reads `GET /reg/admin/users/:username` and `GET /reg/admin/servers/:name/users` are recorded in the
  platform trail (`system.reg.users.get`, `system.reg.servers.users.list`); the first also in the account's own
  trail (`account.readByAdmin`).
- `bin/breach-scope.js`: the report has a `platformTrail` section (Markdown section 6b) listing the administration
  acts on the account in the window.
- A username search is recorded as `search: true`, not a hash.

### Configuration: keys reserved for the next administration features

- New keys, not acted on yet, whose defaults change nothing: `platform.configStore.{ignore, localOnly}` (per core),
  `portal.customCapabilities`, `oauth.developerTerms.{url, version}` and
  `oauth.clientRegistration.limits.{appsPerAccount, creationsPerDay}`. The `oauth.clientRegistration` block now
  accepts `limits`.

### OAuth: app review and publisher decisions over HTTP

- **`/system/admin/oauth`** serves the review acts of `bin/oauth-client.js` and the publisher decisions, for the
  administration portal and scripts (`docs/oauth2.md` § 3d): `GET clients` (`?queue=true&origin=&status=`),
  `GET clients/:clientId`, `POST clients/:clientId/approve` `{ digest, reason? }`, `unvalidate` `{ reason }`,
  `suspend` `{ reason }`, `resume` `{ reason? }`; `GET publishers` (`?status=`), `GET publishers/:userId`,
  `PUT publishers/:userId` `{ status, displayName?, regions?, reason }`. Permissions `oauthClients:read|review`
  and `publishers:read|review` (role `app-reviewer`; `operator`, `auditor` and `viewer` hold the reads). An
  administrator session or the admin key in scope `full` (refused under `break-glass`); no second factor.
- **Region rule, reads included:** these permissions come only from grants at scope `platform` or `region:<r>`;
  a grant at `region:<r>` reaches a row whose `regions` are all `r`, a row with no `regions` needs `platform`. A
  row out of reach answers 404, as a missing one. A reviewer scoped to a region decides only the publisher rows
  assigned to its region; creating a publisher row needs scope `platform`.
- `approve` takes the review digest the reviewer read: `409 stale-resource` without the current digest, and the
  answer does not give the new one (read the client again). A row the registration rules now refuse answers
  `400 invalid-row` on `approve` and `unvalidate`. The two lists take `limit` (1 to 1000) and `skip`.
- Answers never carry a secret hash; a capability URL's token is masked.
- Each act is recorded in the core's platform trail, in the acting administrator's trail and, when that account is
  on this core, in the client owner's (`oauth.client.reviewed`) or publisher's (`oauth.publisher.reviewed`) trail.
  The client owner's / publisher's own trail names the actor `platform-administrator` and carries the reviewer's
  reason.
- `bin/oauth-client.js` `validate`, `unvalidate`, `suspend` and `resume` use the same code; the row's `statusLog`
  now records the CLI as `cli:<OS user>`. A publisher row gains `regions`, `statusLog` and `updatedAt` (older rows
  still read).

### OAuth: current validation of the apps an account granted

- **`POST /oauth2/clients/validation`** `{ clientIds }` (at most 50), with the account's personal token: the
  current `validation` block (`level`, `publisher`, `validatedAt`) and `served` of each app the account granted,
  for the account app's list of connected apps (`docs/oauth2.md` § 1d). An app counts as granted only through the
  server-owned stamps: a consent grant's `grantOf`, or an `app` session `oauth:<id>` carrying its `dataGrantId`.
  Ids not held are left out. Delegated tokens 403; another core's account 421 `wrong_core`. Not audited.

### Platform-wide configuration held in the platform store: the service information (operator notice)

- The service information can be set once for the whole platform, through the API (and so the portal):
  `service.name`, `service.home`, `service.support`, `service.terms`, `service.eventTypes` and
  `service.assets.definitions`.
  - `GET /system/admin/platform-config` lists these keys with, for each: the value and where it comes from
    (`platform-db` or `local`), `effective` (what this core reads), `localOverride` (a store value hiding this
    core's own one), `appliesAt` (`live`, or `restart` for `service.eventTypes`), `sensitive`, `stepUp`,
    `capability` and `locked`; plus `rev` and `coresBehind` (the cores that have not loaded the latest change).
  - `GET`, `PUT` (`{ "value": ... }`) and `DELETE /system/admin/platform-config/:key`. Permissions `config:read`
    and `config:write`. A value the key's schema refuses answers 400 with the errors; a key not listed answers 404.
  - `service.assets.definitions` and `service.eventTypes` reach every app's sign-in UI and every core's event
    validation: https only, and a write needs a recent second factor from an administrator session (the admin key
    does not). The URLs of the other keys are http or https, without credentials, quotes, angle brackets or spaces;
    `service.name` has no control character.
- **A key with no value in the store reads the configuration files and the environment exactly as before. An
  upgrade writes nothing and changes no value.** A store value replaces the local one on every core; deleting it
  gives the local value back. A core whose local value is hidden logs `[platform-config-override]` at start.
- A change is read at once by the core that made it and by the others within `platform.configPollSeconds`
  (default 15). `service.eventTypes`: `/service/info` shows the new URL at once, the cores load the catalogue from
  it at their next start; if it cannot be loaded there (or points to a private, loopback or link-local host), a
  core uses its own local value and logs `[platform-config-fallback]`.
- **The local values stay required**: a core checks `service.name`, `home`, `support`, `terms` and `eventTypes`
  at boot, before it reads the platform store. Keep them in the configuration file (or the service information
  URL) even when the store holds them.
- `bin/platform-config.js` does the same from a core's shell (also with the API down): `list`, `get`, `set`,
  `unset`, `seed` (copies this core's current values where the store has none), `export`, `import`.
- The effective configuration (`GET /system/admin/config/effective`) reports source `platform-db` for a value held
  in the platform store.
- `system.getEventTypesStatus`: `lastError` of a failed download now gives the HTTP status class only
  (`HTTP 4xx`), not the upstream's own status line.
- **Deployments with `serviceInfoUrl`**: when the service information it serves holds `assets.definitions`, that
  value is now the one served (before, the built-in default `https://pryv.github.io/assets-pryv.me/index.json`
  hid it). Check that the URL it gives answers before upgrading.

### Lockdown: administration managed outside the API, per core (operator notice)

- `admin.lockdown` in a core's own configuration file (never in the platform store, no route changes it) marks
  administration as managed elsewhere (a PaaS, GitOps, a front proxy):
  - `capabilities.<capability>: editable | readonly | hidden`: the writes of a `readonly` or `hidden` capability
    answer 403 `admin-lockdown-capability`; `hidden` also leaves it out of the portal context.
  - `platformConfig.readonly: [keys]`: writing or deleting one of these platform configuration keys answers 403
    `admin-lockdown-key`. A key whose own capability is locked is refused too.
- It binds every caller: administrator sessions, the setup session and the admin key, on the `/system` routes and
  on the admin-key writes outside them (`/reg/records`, `/reg/admin/servers/:src/rename/:dst`,
  `/reg/admin/invitations/post`, account deletion by the admin key). Reads are never locked, nor the session
  routes, setup, role management and claim codes.
- An unknown capability or key, or a lock on setup, roles or claim codes, is a boot problem (also reported by
  `bin/check-config.js`). A `platformConfig.readonly` written for a newer release (a key this release does not
  know) stops an older core: remove it before rolling back.
- No block: everything stays editable, as before. Profiles ready to copy: `config/lockdown-profiles/` (`dokku`,
  `gitops`, `behind-cloudflare`, `air-gap`). Lockdown is per core: under GitOps, put the block on every core.
- A core whose lockdown differs from another registered core's logs `[admin-lockdown-drift]` at start.

### Administrators: six roles, grant scopes, a per-core local policy, role management, the platform trail

- **Roles.** `operator`, `support`, `auditor`, `app-reviewer` and `viewer` join `owner`. Each is a fixed bundle of
  the existing permission names (no new name); `owner` holds them all, and only `owner` holds `roles:grant`,
  `claimCodes:mint`, `setup:write`, `delegation:write` and `bootstrap:issue`. An unknown role in a role row gives
  nothing.
- **Scopes.** A grant's scope is `platform`, `region:<id>`, `zone:<id>`, `hosting:<id>` or `core:<id>` (an id is 1 to
  128 of `A-Z a-z 0-9 . _ -`), matched against this core's place in the `hostings` hierarchy (`core.hosting`,
  `default` when unset). An id the hierarchy or the core list does not know never matches (an **orphan** grant gives
  nothing); without a `hostings` hierarchy only `platform`, `hosting:default` and `core:<id>` can match.
  **Platform-wide writes** (`roles:grant`, `claimCodes:mint`, `setup:write`, `config:write`, `dns:write`,
  `mail:write`, `observability:write`, `extId:write`, `cores:write`, `bootstrap:issue`, `delegation:write`) are given
  only by grants at scope `platform`: only a platform owner manages roles and mints claim codes. OAuth client and
  publisher permissions come from `platform` and `region:<r>` grants only. Every other permission comes from a grant
  whose scope covers the core serving the call.
- **Local policy** (`admin.localPolicy`, per-core YAML, never in the platform store):
  `acceptReplicatedGrants` (default true; false: the platform store's grants give nothing on this core),
  `requireLocalScope` (permission names that only this core's local grants give, whatever a replicated grant's
  scope), `localGrants` (`[{ userId, role }]`: the role on this core only, minus the platform-wide writes and the
  OAuth client and publisher permissions). A local grant counts only for an account that holds an active grant in
  the platform store (its session and its revocation live there). The policy binds administrator sessions, never
  the admin key nor a setup session. The master logs the effective policy at boot; boot and
  `bin/check-config.js` refuse an invalid one. Cores holding different policies is expected.
- **Administrator sessions.** `POST /system/admin/session` opens for any account holding an active grant, even one
  that gives no permission on this core (a grant scoped to another core, a local policy refusing it): before, an
  account with no permission on its home core could not sign in. Its answer, `GET /system/admin/session` and the
  portal context's `subject` add **`denied: [{ permission, reason: 'scope' | 'local-policy' }]`**, the permissions of
  the account's roles not held on this core; the session read also gives this core's `localPolicy` when it is not
  the default (with the roles it grants the caller locally, never other accounts'). Revoking a grant takes effect at
  the next request on every core.
- **Role management.**
  - New `PUT /system/admin/roles/:userId` `{ role, scope, expiresAt? }` (`system.roles.set`): grants a role at a
    scope, or replaces the grant of that role and scope. `expiresAt` is in milliseconds since the epoch, in the
    future. Needs `roles:grant` with a recent second factor (admin key or session; not under `break-glass`).
    Replacing the last lasting owner grant with an expiring one answers 400 `last-owner`, as the revocation does.
  - New `GET /system/admin/roles/:userId` (`system.roles.get`, `roles:read`, break-glass) and
    `GET /system/admin/roles/by-username/:username` (`system.roles.getByUsername`, `roles:read`): the latter answers
    on the account's home core only (elsewhere a 400 naming the home core's URL) and is how a username becomes the
    account id a grant needs (role rows never hold a username).
  - Every grant in the role list, the one-account reads and the session read carries **`scopeState`**: `ok`, or
    `orphan`.
  - `POST /system/admin/claim-codes` accepts the six roles and every scope of the grammar; its messages list them.
- **Platform trail.** Each core now stores the audit records of its administration acts (the audited calls
  without an account of this core whose method id starts with `system.`: account, core and status methods of
  `/system`, setup, sessions, roles, claim codes) in its audit storage, under the reserved id `platform-trail`. Each
  record names who acted: `content.record.subject` = `{ via: 'admin-key' | 'session' | 'setup', userId?, sessionId?
  (16 characters), role?, scope?, localGrant? }`, where `role` and `scope` are the grant that gave the route's
  permission on this core; and on what: `target`, `diff` (names and digests only: never a body, an address, a token
  or a secret value; a mail template body is recorded by length and SHA-256), `result`. A refused act keeps its
  subject and target.
  - **No username in clear:** an account is named by its id (when it is an account of this core) and
    `usernameHash`, the keyed hash of its username under the erasure ledger's key
    (`accountErasure.ledger.hmacKey`, else derived from `auth.adminAccessKey`; without either key, the id only),
    in `target`, `diff` and the recorded query (`search` of the users list becomes `searchHash`). The trail
    outlives the accounts it names and is outside their erasure.
  - **Which calls it keeps:** new key **`audit.platformTrail.filter`** (`methods.include` / `methods.exclude`, the
    semantics of the other audit filters, applied together with `audit.storage.filter`). Default
    `include: ['admin-acts']`: the administration acts, without the refused setup-code tries
    (`system.setup.createSession` refusals). Public traffic without an account (`auth.register`,
    `auth.emailChallenge*`, `oauth.*` events without a user, `sso.refused`, `mfa.recover`) stays in syslog only
    unless named there (e.g. `include: ['admin-acts', 'auth.register']`, or `['all']` for every call without an
    account; naming `system.setup.createSession` keeps its refusals). A refused `POST /system/admin/cores/ack`
    (anyone can call it) is logged, never stored. Boot and `bin/check-config.js` refuse a malformed filter and warn
    about names that select nothing.
  - **Attribution fix:** calls of the `/system` account, core and status methods made with an administrator session
    are recorded under `admin-session` with the account (they were all recorded under `admin`).
  - The `/system` routes served without an API method (certificates, mail templates, users validate / update /
    delete, delegation invite / create-account, cores ack) now have method ids (`system.certs.list`,
    `system.certs.renew`, `system.mailTemplates.list|get|set|delete`, `system.mail.sendTest`,
    `system.users.validate`, `system.users.update`, `system.users.delete`, `system.delegation.invite`,
    `system.delegation.createAccount`, `system.cores.ack`) and record their acts, done or refused (the reads among
    them are not audited).
  - `system.getUserInfo` and `system.getAccess` are now audited, in the platform trail and in the read account's own
    trail when it is on this core (`account.readByAdmin`). An act of an administrator session is also recorded in
    the administrator's own trail (`admin.act`) when its account is on this core; a grant or a revocation in the
    grantee's (`admin.role.granted`, `admin.role.revoked`).
  - New **`GET /system/admin/audit`** (`system.audit.get`, `audit:read`, not break-glass, not itself audited):
    `fromTime`, `toTime` (seconds), `methodId`, `subject` (an account id, `admin-key` or `setup`), `target` (a value
    the act names: an account id, a username hash, a namespace...),
    `limit` (default 100, at most 1000), `skip` (at most 10000: read further by narrowing `toTime`); most recent
    first; `skip` and `limit` count matching records, and `hasMore` says whether more may follow (with a `subject`
    or `target` filter at most 20000 records are read per page: `scanLimitReached: true` then). Each core answers
    for its own trail (no aggregation across cores). It answers 503 when audit is off or the audit storage does not
    keep the trail.
  - Grants, revocations, claim codes (role, scope and lifetime, never the code), claims and the first
    administrator name the account and the role and scope in their platform-trail record, also when the act is
    refused.
  - An account erased with the admin key (`DELETE /users/:username`, `auth.delete`) is an administration act: kept
    by default (`admin-acts`), done calls only, with `subject: { via: 'admin-key' }` and `target: { userId,
    usernameHash }`. A deletion by the account's holder, and a refused deletion, stay in syslog unless
    `audit.platformTrail.filter` names `auth.delete`.
  - The acts of `bin/admin.js` (`roles grant` / `revoke`, `sessions revoke`, `claim-code`, `setup-code --new`,
    `setup finish`) are recorded in the platform trail too (ids `admin.cli.role.granted`, `admin.cli.role.deleted`,
    `admin.cli.sessions.revoked`, `admin.cli.claimCode.created`, `admin.cli.setupCode.replaced`,
    `admin.cli.setup.finished`), with `subject: { via: 'cli', osUser }`, the account by id and the role and scope;
    never a code. `GET /system/admin/audit` takes `subject=cli`.
  - The admin-key writes under `/reg` are recorded as administration acts, done or refused:
    `GET /reg/admin/servers/:src/rename/:dst` (`system.reg.servers.rename`: both core ids, the number of accounts
    and external ids moved), `GET /reg/admin/invitations/post` (`system.reg.invitations.create`: how many, never a
    token nor the description), `POST /reg/records` and `DELETE /reg/records/:subdomain` (`system.reg.records.set` /
    `.delete`: the name and the kinds of record, not their values).
  - **Whatever selected a record** (including public ids opted in through `audit.platformTrail.filter`), the stored
    copy holds no username and no error message in clear: `content.message` is dropped (it may quote the input, a
    username or an email; `content.id` says what was refused; the `HTTP <status>` of a refused handler route is
    kept), and usernames in `content.query`, the record's `target` and `diff` and the delegation stamp become their
    keyed hash. Syslog keeps the record as before. An opted-in public record keeps the caller's IP address.
  - Next to each keyed hash, a record part holds **`hashKeyId`**, the id of the key that made it (the erasure
    ledger's `keyId`): records made before and after a key change (an explicit `accountErasure.ledger.hmacKey` set,
    or the admin key rotated without one) are told apart. Set `accountErasure.ledger.hmacKey` explicitly to keep the
    hashes stable across an admin key rotation.
  - A filtered read of `GET /system/admin/audit` stopped by the scan limit (`scanLimitReached: true`) also answers
    **`scannedToTime`**, the time of the last record scanned: continue with `toTime` = that value and `skip: 0`.
    `toTime` is inclusive, so records sharing that time come again: drop by `id` those already read.
  - **Upgrade note:** the administration acts, which reached syslog only, are now also stored: audit storage grows
    with administration traffic (public traffic is not stored unless `audit.platformTrail.filter` names it). There
    is no retention of the platform trail in this release (as for every audit trail). The platform trail is not part of an account
    backup, and a restore refuses `platform-trail` as an account id (in the backup or as the id an account is remapped to).
- **`GET /system/admin/users`** takes optional `limit`, `skip` and `search` (a username prefix) and answers `total`;
  without them the answer is unchanged.
- **Security:** an administrator session may now hold its permission through a grant covering this core only, so
  the account routes no longer act beyond this core for a session: `PUT /system/users` answers 404 for a username
  with no account on this core, `POST /system/users/validate` refuses a `core` other than this one before anything
  is reserved, and `GET /system/accesses/:accessId` on a multi-core platform answers 404 for an access of another
  core's account. The admin key keeps the platform-wide behaviour.
- **Fixed:** `audit.storage.filter` and `audit.syslog.filter` with `include: ['all']` and a non-empty `exclude`
  selected nothing (`all` was read as a method id): an operator excluding a few methods lost the whole audit, in
  syslog and in storage. They now select every audited method but the excluded ones.
- **Upgrade note (`hostings`):** boot and `bin/check-config.js` now refuse a `hostings` hierarchy in which a zone key
  appears in two regions or a hosting key in two zones (a `zone:` or `hosting:` scope would be ambiguous): rename
  the duplicate before upgrading. With unchanged configuration, an existing `owner` at `platform` keeps every
  permission on every core.
- `bin/admin.js`: `roles grant <userId|username> --role <r> --scope <s> [--expires 90m|12h|30d|<ISO date>] [--force]`;
  `roles list` marks orphan scopes; `audit tail [--method <id>] [--since 90m|12h|30d|<ISO date>] [--limit <n>]`
  prints the last records of this core's platform trail (read from the audit storage, so it works while the API is
  down).

### Events: write methods refuse an event the access cannot read

- `events.update`, `events.delete` and `events.deleteAttachment` now refuse an event that `events.getOne` hides from
  the access: one of its streams is held at `none` or `create-only` (own grant or inherited), even when another of
  its streams grants `contribute`; or, for an access migrated from v1 that carries forced streams, the event is
  outside them. The refusal is the error `events.getOne` gives for that event (`403 forbidden`).
- Behaviour change: an app or shared access that could update, trash or delete such an event, or remove one of its
  attachments, now gets that error and the event is left as it was. Personal accesses are unchanged, and so are
  events whose streams are each readable to the access or covered by none of its grants.
- `events.update`, `events.delete` and `events.deleteAttachment` on the id of a deleted event now answer
  `404 unknown-resource` (they could fail with an internal error).
- `events.update`, `events.delete` and `events.deleteAttachment` on an event of the CMC plugin-internal subtree now
  answer `404 unknown-resource` to every access, personal included, as `events.getOne` does (was `403` with
  `cmc-protected-event-write` for an app or shared access; a personal access could update or delete it). Events the
  caller can see (the CMC inbox, a group's member records) keep the `403 cmc-protected-event-write` refusal.
- `events.update`, `events.delete` and `events.deleteAttachment` on an event of the account-delegation internal
  subtree now answer `404 unknown-resource` to every access, personal included, as `events.getOne` does (was
  `400 delegation-managed-resource`). An event on the namespace root, which those accesses can read, keeps
  `delegation-managed-resource`.
- `events.deleteAttachment` now applies the refusals of `events.delete`: an attachment of a CMC inbox, internal or
  member-record event cannot be removed by an app or shared access (`cmc-protected-event-write`), nor one of an
  emails container item (`emails-reserved-stream`, personal token included), an account event or an
  account-delegation event; a shared-secret item cannot be modified (`shared-secret-immutable`).
- Forced streams (accesses migrated from v1) are judged in every store an event's streams belong to, not only the
  store of its first stream, on reads and writes alike.
- Unchanged, by design: a producer holding `create-only` or `contribute` on one of a series event's streams may still
  append HF points to it even when it cannot read the event (no event content is returned); and `streams.delete`,
  which requires `manage` on the whole deleted subtree, still removes those streams from (or merges into the parent)
  the events that also sit in a stream the access cannot read.

### PostgreSQL audit: reading one access's audit trail no longer walks the account's trail (operator notice)

- Every app token may read the audit trail of its own access (`events.get` on `:_audit:access-<its id>`). On the
  PostgreSQL audit engine that read every audit record of the account to make a page (about 100 to 130 ms for 20
  records on an account of 200 000, whatever the access). It now reads the access's records in time order from a
  new table: 0.3 ms for the same page (a page 5 000 records deep: 185 ms before, 54 ms now; 500 records: 151 ms
  before, 10 ms now). Measured on PostgreSQL 16, 1 million audit records, data in memory. A read that also filters
  by type keeps the previous plan (it is served by the type index). The `:_audit:accesses` listing (the account
  owner's) no longer reads every record of the account either: 280 ms before, 1.2 ms now (24 accesses). Results
  are the same rows in the same order; the stream filter that keeps one access out of another's trail is applied
  exactly as before.
- A read naming several accesses' trails at once (a personal token asking for 2 to 500 `:_audit:access-...`
  streams in one query) uses the table too, merging the accesses' records in time order: 80 accesses holding few
  or old records, 5.5 s before, 21 ms now (480 accesses: 32 s before, 0.13 s now, most of it planning the
  statement). Where the previous plan was already fast it can be slower by the time spent planning (100 accesses
  whose recent records fill the page: 5.5 ms before, 26 ms now; 500: 22 ms before, 143 ms now), and a read without
  limit of accesses holding most of the trail takes about twice as long (196 000 records: 1.35 s before, 3.1 s
  now). With a type filter, more than 500 accesses, or a stream that is not an access (`:_audit:accesses`,
  an action), it reads as before. The plan follows the database's statistics: the first-start fill ends with a
  `VACUUM (ANALYZE)` of `audit_event_streams` (about 0.5 s per million audit records, measured idle and with audit
  writes going on; they are not blocked), without which a page of 20 next to an access holding most records could
  take about 0.3 s instead of a few milliseconds until autovacuum's first pass. If that `VACUUM` fails, the log says
  so and the table is used all the same.
- **New in the database:** table `audit_event_streams` (the access ids named by each audit record), a one-row table
  `audit_event_streams_state`, two triggers on `audit_events` (`audit_event_streams_put`,
  `audit_event_streams_drop`) and their functions. Created at every start when missing; the triggers keep the table
  exact whatever writes or deletes audit records (this release, a previous one, a restore, a hand statement).
  Disk: about 360 MB per million audit records (one row per record naming one access; 32-character ids), about
  half the size of `audit_events` itself. Each audited API call writes one more small row per access it names:
  measured median time of an audit insert 2.92 ms without, 2.99 ms with (within noise), the slowest 1 % 3.6 ms
  without, 6.8 ms with. Erasing the audit trail of an account of 200 000 records takes about 1.5 s instead of
  0.5 s.
- **First start of this release** (`migrations.autoRunOnStart`, the default; also with a SQLite base storage and
  the PostgreSQL audit engine): the core fills the table before serving, in batches of 20 000 records, saying so in
  its log (`audit stream index: building ...`, progress every 10 s, `VACUUM (ANALYZE) audit_event_streams in N ms`,
  then `complete, N audit records read in N ms`). Measured: about 31 s per million audit records (the `VACUUM`
  included) (PostgreSQL 16, data in memory, `shared_buffers` 128 MB), about
  470 MB of WAL per million. Installing the triggers at that start takes milliseconds (18 ms with audit writes
  going on), but waits for whatever holds a conflicting lock on `audit_events`, audit writes queuing behind it: seen
  once at 0.8 s, right after a large deletion (most likely an autovacuum, which yields after a second). Writes go on
  meanwhile (there are none from this core while it starts). A start stopped in the
  middle resumes where it was, not from zero. Two processes filling at once are serialized: the second waits,
  then finds the table complete. Later starts: one query. If the fill fails, the core starts anyway, says so in
  its log, and reads keep the previous plan until a later start completes it. An orchestrator's start timeout
  must allow for the fill on a large audit table. The fill uses one database connection of its own (application
  name `open-pryv.io audit stream index`), outside `storages.engines.postgresql.max`. A rebuild from zero while
  another core serves (a repair, see below) empties the table first: that waits for reads of the table in progress,
  2 s at a time, so audit writes queue for 2 s at most.
- **Large audit table: measure on a copy first** (the rate above is a floor: under write load or when the table
  does not fit in memory it is slower), and if the wait at the first start is too long, **fill the table by hand
  before upgrading**, while the previous release serves (it ignores these objects; its writes and deletes are
  kept in the table by the triggers from the moment they exist). Run, in `psql` on the core's database:

  ```sql
  CREATE TABLE IF NOT EXISTS audit_event_streams (user_id TEXT NOT NULL, stream_id TEXT NOT NULL,
    time DOUBLE PRECISION NOT NULL, eventid TEXT NOT NULL, PRIMARY KEY (user_id, stream_id, time, eventid));
  CREATE TABLE IF NOT EXISTS audit_event_streams_state (id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
    complete BOOLEAN NOT NULL, cursor_user_id TEXT, cursor_eventid TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
  CREATE OR REPLACE FUNCTION audit_event_streams_put() RETURNS trigger LANGUAGE plpgsql AS $f$
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      PERFORM pg_advisory_xact_lock_shared(1886544226);
      IF OLD.time IS NOT NULL AND OLD.stream_ids IS NOT NULL THEN
        DELETE FROM audit_event_streams WHERE user_id = OLD.user_id AND time = OLD.time AND eventid = OLD.eventid
          AND stream_id = ANY (string_to_array(OLD.stream_ids, ' '));
      END IF;
    END IF;
    IF NEW.time IS NOT NULL AND NEW.stream_ids IS NOT NULL AND position('access-' IN NEW.stream_ids) > 0 THEN
      INSERT INTO audit_event_streams (user_id, stream_id, time, eventid)
        SELECT NEW.user_id, t, NEW.time, NEW.eventid FROM unnest(string_to_array(NEW.stream_ids, ' ')) AS t
        WHERE left(t, 7) = 'access-'
      ON CONFLICT DO NOTHING;
    END IF;
    RETURN NULL;
  END;
  $f$;
  CREATE OR REPLACE FUNCTION audit_event_streams_drop() RETURNS trigger LANGUAGE plpgsql AS $f$
  DECLARE
    emptied text[];
  BEGIN
    PERFORM pg_advisory_xact_lock_shared(1886544226);
    WITH e AS MATERIALIZED (
      SELECT u.user_id FROM (SELECT DISTINCT g.user_id FROM gone g) u
        WHERE NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.user_id = u.user_id)
    ), d AS (
      DELETE FROM audit_event_streams s USING e WHERE s.user_id = e.user_id
    )
    SELECT array_agg(e.user_id) INTO emptied FROM e;
    IF EXISTS (SELECT 1 FROM gone g WHERE emptied IS NULL OR g.user_id <> ALL (emptied)) THEN
      DELETE FROM audit_event_streams s USING (
        SELECT g.user_id, t AS stream_id, g.time, g.eventid FROM gone g, unnest(string_to_array(g.stream_ids, ' ')) AS t
        WHERE g.time IS NOT NULL AND left(t, 7) = 'access-' AND (emptied IS NULL OR g.user_id <> ALL (emptied))
      ) k
      WHERE s.user_id = k.user_id AND s.stream_id = k.stream_id AND s.time = k.time AND s.eventid = k.eventid;
    END IF;
    RETURN NULL;
  END;
  $f$;
  SET lock_timeout = '2s';
  CREATE TRIGGER audit_event_streams_put AFTER INSERT OR UPDATE OF stream_ids, time, user_id, eventid
    ON audit_events FOR EACH ROW EXECUTE FUNCTION audit_event_streams_put();
  CREATE TRIGGER audit_event_streams_drop AFTER DELETE ON audit_events
    REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION audit_event_streams_drop();
  RESET lock_timeout;
  BEGIN;
  SELECT pg_advisory_xact_lock(1886544226);
  INSERT INTO audit_event_streams (user_id, stream_id, time, eventid)
    SELECT a.user_id, t, a.time, a.eventid FROM audit_events a, unnest(string_to_array(a.stream_ids, ' ')) AS t
    WHERE a.time IS NOT NULL AND left(t, 7) = 'access-'
  ON CONFLICT DO NOTHING;
  INSERT INTO audit_event_streams_state (complete) VALUES (true)
    ON CONFLICT (id) DO UPDATE SET complete = true, cursor_user_id = NULL, cursor_eventid = NULL, updated_at = now();
  COMMIT;
  VACUUM (ANALYZE) audit_event_streams;
  ```

  A `CREATE TRIGGER` that times out (it waits for the audit inserts in flight) is simply run again; one that
  reports the trigger exists already is done (then run only what follows it). The last
  transaction is one statement over the whole table: audit deletions (account erasures) and updates wait for it,
  audit writes do not. An account deletion served by the API that waits that long is stopped by
  `storages.engines.postgresql.statementTimeoutMs` (default 30 s) and answers an error: run the by-hand fill in a
  quiet window. The first start of the release then finds the table complete. A by-hand fill that fails leaves the
  state absent or incomplete: the start fills the table itself. Everything here was measured on PostgreSQL 16 (the
  core supports 14 and later).
- **With `migrations.autoRunOnStart: false`:** reads keep the previous plan (a warning says so at start) until
  `node bin/migrate.js up` has run; running workers pick the new plan up within a minute.
- **Never disable or drop these triggers while a core serves.** Records written or deleted meanwhile are missed,
  and a core already reading through the table hides them. If it happened, restart every core on that database:
  the start finds the trigger missing or disabled, repairs it and rebuilds the table from zero.
- **Loads that bypass triggers** (`pg_restore --disable-triggers` of `audit_events` alone, a session with
  `session_replication_role = replica`, `TRUNCATE audit_events` by hand) leave the table inexact, and the core
  cannot detect it: after such a load the triggers are in place and firing again. After any such load, force the
  rebuild by hand, core stopped: `UPDATE audit_event_streams_state SET complete = false, cursor_user_id = NULL,
  cursor_eventid = NULL, updated_at = now();` then start (a fill from zero empties the table first). With
  `TRUNCATE audit_events`, also `TRUNCATE audit_event_streams;`. Only a trigger found missing or disabled AT a
  start is repaired without help. A full `pg_dump` / `pg_restore` of the database needs nothing: the table and its
  state are restored as dumped, from the same snapshot as `audit_events`, and the triggers are created after the
  data.
- **Rolling back to the previous release:** nothing to do. It ignores the table, and the triggers (still
  installed) keep it exact, so coming back to this release needs no rebuild. To remove everything (previous
  release kept for good, core stopped), all together, never the triggers alone:
  `DROP TRIGGER audit_event_streams_put ON audit_events;` `DROP TRIGGER audit_event_streams_drop ON audit_events;`
  `DROP FUNCTION audit_event_streams_put();` `DROP FUNCTION audit_event_streams_drop();`
  `DROP TABLE audit_event_streams, audit_event_streams_state;`
- Records without a `time` (the core writes none) are not in the table: a read of one access does not return them.
  Check before upgrading: `SELECT count(*) FROM audit_events WHERE time IS NULL;` should be 0.
- SQLite audit engine: unchanged (it already reads one access's records through its full-text index): under 1 ms
  for a page of 20 of any access on a 1-million-record audit file.

### PostgreSQL: one order for events sharing a time, new time index (operator notice)

- `events.get` and audit reads on PostgreSQL return events (records) sharing a `time` in one order, by id in the
  direction of the time sort: pages read with `skip` no longer repeat or miss one. SQLite already did.
- **First start of this release on PostgreSQL** (a migration, `migrations.autoRunOnStart`; else
  `node bin/migrate.js up`): builds the index `idx_event_time_id` on `events (user_id, time, id)` and
  `idx_audit_time_id` on `audit_events (user_id, time, eventid)`, then drops `idx_event_time` and `idx_audit_time`,
  which they replace. Both builds run `CONCURRENTLY`: the table stays readable and writable, the start waits for
  the build (the log says `building idx_... CONCURRENTLY` before each one, and the time it took after). Two
  processes running the migration at once are serialized: the second waits, then finds the indexes built.
- **How long.** Measured on an idle test machine, data in memory (PostgreSQL 16): about 3.5 s per million rows and
  per table (a plain build: 2.7 s). Take it as a floor, not a promise: a build slows down more than linearly once
  the table exceeds `maintenance_work_mem`, and under write load. For a large database, measure on a copy. Disk:
  each new index is about 1.5 times the one it replaces (74 MB instead of 50 MB per million rows with
  32-character ids); both coexist until the old one is dropped.
- **What can make the start longer.** A concurrent build also waits for the transactions open on the same
  database when it starts its phases: a previous instance still serving during a zero-downtime deploy (a slow
  client draining a streamed `events.get` keeps one open), any long session. An orchestrator's start or health
  timeout must exceed the build: a core stopped mid-build leaves an invalid index, and the next start drops it and
  builds again from zero, so a timeout shorter than the build never converges.
- **Large database: build the indexes by hand before upgrading**, while the previous release serves (reads and
  writes go on; the previous release works with the new indexes present):
  `CREATE INDEX CONCURRENTLY idx_event_time_id ON events (user_id, time, id);` and
  `CREATE INDEX CONCURRENTLY idx_audit_time_id ON audit_events (user_id, time, eventid);`. The migration then only
  drops `idx_event_time` and `idx_audit_time`. A by-hand build that fails leaves an invalid index: drop it
  (`DROP INDEX CONCURRENTLY idx_event_time_id;`) before building again (the migration would also drop and rebuild
  it). Do not run `node bin/migrate.js up` from the new image against a database the previous release still
  serves: it runs every pending migration of this release, not only this one. Do not start or restart a process
  of the previous release during that by-hand build: its start asks for a lock on the table that holds writes back
  until the build ends, and can make PostgreSQL abort the build (`deadlock detected`, an invalid index left). From this release on, a
  process starting during a build no longer does.
- **If the build fails** (disk full, a server-side limit), the core does not start; it says why. The build itself
  runs with no statement or lock time limit, so a `statement_timeout` set on the role or the database does not
  cancel it. The invalid index left keeps its disk until the next start drops it.
- **With `migrations.autoRunOnStart: false`**, until `node bin/migrate.js up` runs, results are already in the new
  order, but a restricted page sorts its time ties above the old index (slower on large accounts).
- **Rolling back to the previous release:** at its first start it builds `idx_event_time` and `idx_audit_time`
  again, NOT concurrently (writes on the table wait: about 2 s per million rows each). Coming back to this release
  afterwards, the migration is recorded and does not run again: both indexes stay. Drop the old ones by hand:
  `DROP INDEX CONCURRENTLY idx_event_time;` and `DROP INDEX CONCURRENTLY idx_audit_time;`.
- A core using a SQLite base storage with the PostgreSQL audit engine runs no PostgreSQL migration: its existing
  `audit_events` keeps `idx_audit_time` (the order is still fixed; a page then sorts its time ties). To get the
  new index there, run at any time (reads and writes go on):
  `CREATE INDEX CONCURRENTLY idx_audit_time_id ON audit_events (user_id, time, eventid);` then
  `DROP INDEX CONCURRENTLY idx_audit_time;`. If that build fails, nothing heals it in this setup: drop the invalid
  index (`DROP INDEX CONCURRENTLY idx_audit_time_id;`) before building again. A fresh database gets the new
  indexes in any setup.
- Events sharing a time come back by id on PostgreSQL and in creation order on SQLite: each engine keeps one
  order, the two orders differ.

### Operators (PostgreSQL): migrations run one at a time, and say who they wait for

- Two processes applying migrations on one database (a starting core and `node bin/migrate.js up`, two cores) are
  serialized: the second waits for the first, then applies only what is left. The waiting process logs who holds the
  lock, e.g. `[migrations] postgresql: another process is applying migrations; waiting for it (lock held by pid 4242
  from 10.0.0.5 (open-pryv.io migrations))`, repeats it every minute with the time waited, and logs
  `lock obtained after ...`. There is no time limit on that wait: a core does not start with pending migrations. A
  holder that is alive but stuck can be found with that pid in `pg_stat_activity`. The time sort index build logs the
  same way (`time sort indexes: ...`).
- The lock uses one connection of its own per process during the run, outside `storages.engines.postgresql.max`
  (application names `open-pryv.io migrations` and `open-pryv.io time sort indexes`).
- A warning `... another process may have run at the same time` means the lock did not hold for the whole run (its
  connection was lost, or a transaction-mode connection pooler sits between the core and PostgreSQL: migrations need
  a direct or session-mode connection). Check the logs of the other process.

### Access tokens and session ids no longer stored in clear (operator notice)

Nothing changes for clients: the same tokens, the same `token` and `apiEndpoint` in every response, the same
errors, no forced sign-in. What changes is how the core stores them, and what an operator must know to upgrade,
roll back or change a key.

- **Stored form.** Every access token and personal session id is stored as a keyed hash (HMAC-SHA256, the only
  lookup key) plus an encrypted copy (AES-256-GCM, opened when the access is read). The stored `integrity` of an
  access (an unkeyed hash of the access, its token included, which would let a short token chosen by a caller or a
  legacy one be tested offline) is sealed the same way in its column and opened when the access is read: the API,
  backups and `bin/integrity-check.js` see the same `ACCESS:0:...` value as before. A database dump or a stolen
  data file no longer holds a token in clear, nor a value to test a guessed token against, whoever chose the
  token. The keys derive from the new optional **`auth.accessTokensKey`**
  (base64, 32 bytes; SECRET, YAML only; a placeholder value refuses the boot) when set, else from
  `auth.adminAccessKey`. Nothing to configure on an existing platform. The keys never enter the database.
- **Deleted accesses keep no token.** The deletion record of an access, and the earlier versions (history rows) of
  a deleted access, no longer keep its token: it is dropped at deletion, and the first start drops it from the
  accesses deleted before the upgrade. The `integrity` of a deletion record is computed without it and now
  verifies on the record the API returns (which never carried the token). A backup restored from before this
  release loses the token of its deleted accesses at restore. `bin/hfs-author-scrub.js` maps the tokens of live
  and deleted accesses to repair the authors of high-frequency series written before 2.0.0-rc.40: a core that
  upgrades from an earlier release and never ran it must run it with this image **before the first start** (the
  start drops the tokens of deleted accesses; afterwards the tool resolves live accesses only). With access integrity
  off (`integrity.isActive.accesses: false`), a deletion record keeps the integrity value it had (computed with the
  token, it no longer verifies): the integrity check reports such records if integrity is switched on again.
- **Audit records of access writes carry the key only.** The audit record of `accesses.create` named the access by
  `content.record.key` and also copied its `integrity` hash in `content.record.integrity`: the hash is no longer
  written, and the first start removes it from the records already stored, in whichever engine holds the audit
  (`storages.audit.engine`, SQLite by default, whatever the base engine). SQLite: one walk over the users' audit
  databases, each changed database vacuumed, recorded by a marker file `audit-access-integrity-scrubbed.done` in
  the users directory. PostgreSQL: one statement over `audit_events` (migration `20261127_120500`; the first run
  scans the table to build the index `idx_audit_access_integrity`, which stays empty, so the same statement run at
  every start costs nothing). After a rollback, the next start of this image also scrubs the records the earlier
  image wrote meanwhile. The breach-scope report shows such a write with its key only. Syslog lines already sent
  and audit exports or backups taken before the upgrade still carry the hash.
- **Pending deletion notices.** The endpoint of a revoke notice to a peer platform, kept by the core while an
  account is erased and the peer could not be reached (it holds a token of an access on the peer), is sealed the
  same way while the notice is pending; once delivered or given up it is stored without the token, as before. A
  notice whose stored endpoint does not open is given up unsent (reason `cmc-notice-credential-unreadable`).
- **First start of this release.** Before the workers start, every stored token is converted in place: live,
  deleted and history accesses, and sessions (expired sessions are removed), every stored access `integrity` is
  sealed and every pending deletion notice too. One HMAC, two encryptions and one row update per access; on
  PostgreSQL it is a migration (tokens first, then the integrity values once their indexes exist). With `migrations.autoRunOnStart: false`, integrity values alone waiting for the
  conversion only warn (lookups do not use them). With `migrations.autoRunOnStart: false` the core refuses to
  start while stored tokens wait for the conversion (they could not be looked up): run `node bin/migrate.js up`,
  then start. On SQLite the user databases are walked once (a marker file `accesses-token-protected.done` in the
  users directory records it) and any database the walk missed is converted at its first use. The same pass runs
  at every start: rows written in clear since (see rollback below) are converted again.
- **An access left in clear.** On PostgreSQL, a row in clear whose token another live access of the same user
  already holds in protected form (possible only after a rollback during which the earlier image accepted a
  chosen token twice) cannot be converted: the start warns with the count, the row keeps its token in clear at
  rest and cannot be looked up. `node bin/access-tokens.js status` lists such rows (`accessesInClear`). Fix:
  delete one of the two accesses; the next start converts the other.
- **Changing the key refuses the start.** A core that finds tokens protected under another key than the
  configured one (after changing `auth.accessTokensKey`, or `auth.adminAccessKey` while `auth.accessTokensKey` is
  not set) stops with a message naming the fix, because every app, shared and personal token would be rejected
  otherwise. Fix: restore the previous key, or, core stopped, write the previous value to a file and run
  `node bin/access-tokens.js rekey --previous-key-file <path>`, then start. Set `auth.accessTokensKey` to rotate
  `auth.adminAccessKey` independently; switching to it is itself a key change (run `rekey` with the
  `auth.adminAccessKey` value). Cores of one platform may use different values of `auth.accessTokensKey`.
- **Rollback to an earlier image.** An earlier image cannot read the new stored form: every token would be
  rejected. Before starting it, with this image and the core stopped, run `node bin/access-tokens.js unprotect
  --yes` (writes the clear tokens, session ids, access integrity values and notice endpoints back and restores
  the clear-token index; the tokens dropped from deleted accesses stay dropped), then start the earlier
  image without starting this one again. The tools of this image (`status`, `bin/backup.js`, ...) leave the rows
  in clear after `unprotect` (on SQLite a marker file `accesses-token-unprotected` records it until the next start
  of this image); `bin/migrate.js up` is a start and converts them. If `unprotect` stops because live accesses
  share a token, it names them: delete all but one of each, run it again. If the earlier image was started without
  `unprotect`, nothing is lost: starting this image again converts back what was written in the meantime (sessions
  opened meanwhile included). Several cores sharing one PostgreSQL database must be upgraded together.
- **Old clear copies.** The upgrade cannot reach copies made before it: database dumps and backups taken earlier
  (treat them as credential stores), and, until vacuum, the old row versions in the data files. On PostgreSQL run
  `VACUUM (FULL) accesses, sessions, cmc_deletion_notices;` once after the upgrade if the old values must be gone
  from the data files (it locks those tables while it runs), and `VACUUM (FULL) audit_events;` for the old
  integrity copies of the audit records (a large table: plan the lock). On SQLite the first start vacuums each user
  database it converts, each audit database it scrubs and the shared database (a database converted later, at its
  first use, is not, nor is the deletion-notice database: run `VACUUM` on them if the old copies must be gone).
  Backups made by
  `bin/backup.js` still hold the tokens in clear (they restore on a core with another key): encrypt them. A
  PostgreSQL server that logs statement parameters (`log_statement = 'all'` or `'mod'`, with the default
  `log_parameter_max_length`) records in its log the clear tokens bound by the one-time conversion and by
  `unprotect`: turn that logging off for the upgrade, or purge those log files after it.
- **Not in this change.** Credentials held elsewhere in the stores stay in clear: the credential URLs CMC peers
  keep in an access's `clientData` (for the life of the relationship), the retry queue of an account's CMC
  deliveries (up to about 30 hours), and a token handed over through a one-time shared secret until it is
  consumed or read after its expiry.
- **`bin/access-tokens.js status`** (read-only): counts of rows in clear, under the configured key, and under other
  keys, for tokens, sessions, access integrity values (`accessIntegrity`) and pending notice endpoints
  (`deletionNotices`). `rekey` and `unprotect` cover them too. `rekey` goes on past an integrity value that does
  not open under its previous key (damaged), names it (user id, access id) and exits 2: set that row's `integrity`
  to NULL, core stopped, then start (the integrity check reports it as "missing integrity property"). A pending
  deletion notice under a key `rekey` was not given is not refused at start: it is given up unsent.
- **`bin/integrity-check.js`** reports an access whose stored token does not open (copied from a core with another
  key, or damaged) as an error of its user, "integrity not verifiable", and checks the others; API reads of that
  access still fail. An access whose stored integrity does not open (damaged, or copied from another account) is
  read without it and reported as "missing integrity property". On PostgreSQL the migrations of this release also
  add small indexes so the checks of every start, and the token drop of each deletion, read no whole table.

### Operators (PostgreSQL): the unindexed-user guard locks per account instead of on the index row

- The guard that refuses rows for a user id missing from `users_index` no longer takes a row lock on the account's
  index entry for every insert. Inserts take a shared per-account advisory lock (transaction scoped), and a new
  trigger `lock_user_index_removal` on `users_index` (`BEFORE DELETE OR UPDATE OF user_id`) takes it exclusive, so
  an account erasure still waits for the inserts in flight and no row is stored after the index entry is gone.
  Many concurrent writers of one account no longer contend on that row. Nothing to do: installed at boot, like the
  insert triggers; a missing `lock_user_index_removal` trigger is created again at boot, a disabled one enabled
  again with a warning. If it cannot be installed (logged at error), inserts keep the row lock of the previous
  release until a later boot succeeds: the guard stays complete. Outside READ COMMITTED (an operator default)
  inserts keep the row lock.
- Do not drop or disable `lock_user_index_removal` on its own: the insert triggers rely on it. A session that deletes
  from `users_index` with triggers off (`session_replication_role = replica`, `pg_restore --disable-triggers`) no
  longer waits for the inserts in flight: run such tools with every process stopped. To remove the guard
  (every process stopped), the rollback SQL of the guard gains two lines, run with the others:

  ```sql
  DROP TRIGGER IF EXISTS lock_user_index_removal ON users_index;
  DROP FUNCTION IF EXISTS lock_user_index_removal();
  ```

  A previous release starting on the database puts its own insert body back; the extra trigger is harmless to it.
- Advisory locks use PostgreSQL's shared lock table (about `max_locks_per_transaction` x `max_connections`, 6400 by
  default). One transaction inserting guarded rows for thousands of distinct accounts with the triggers on now fails
  with `out of shared memory`. Bulk loads use `pg_restore --disable-triggers` or `SET pryv.unindexed_writes =
  'allow'`, which take no lock (as documented for the guard).

### Operators (Let's Encrypt): port 80 is bound only for the http-01 challenge

- With `letsEncrypt.enabled`, the master used to bind `0.0.0.0:80` for the ACME challenge server whatever the
  challenge, including DNS-01 deployments (`dns.active` with `dns.domain`, or a `dns.domain` cluster member with
  `letsEncrypt.certRenewer: false`), where it only answered 404. It now binds port 80 only when the derived
  challenge is http-01 (`dnsLess.publicUrl`, or a per-core `core.url`), and logs
  `[acme] dns-01 challenge: port 80 not bound` otherwise. A reverse proxy in front of a DNS-01 core can now listen
  on 80 (for an HTTPS redirect) without depending on which process starts first; before, a master started first
  held the port and the proxy failed to start. Nothing to do for http-01 deployments. A DNS-01 deployment that
  relied on the core's 404 on port 80 now gets a refused connection there unless something else listens.

### Operators: `bin/check-config.js` reads the files boot reads with `--config`

- A core started with `--config config/host-config.yml` and its secrets in `config/override-config.yml` was reported
  with false problems (`auth.adminAccessKey`, `auth.filesReadTokenSecret`, `platform.piiHmacKey` missing): the check
  read only the file it was given. A file not named `override-config.yml` is now checked as the `--config` file, as
  boot reads it: `config/override-config.yml` and `config/bootstrap-config.yml` above it when present (a key set in
  both files is taken from the override, both skipped under `NODE_ENV=test`), the environment above it, and
  `config/<NODE_ENV>-config.yml` no longer added under it (boot does not read it with `--config`). A file named
  `override-config.yml` is checked as before (the Docker usage `check-config /app/config/override-config.yml`).
  `check-config <config-file> <override-file>` names both files. Every run prints the files it read.

### Operators (backup): a restore into a running core invalidates its caches

- `bin/backup.js --restore` (with `--overwrite` on an account the core serves) writes the storage from its own
  process; the API workers could then serve the pre-restore stream tree and accesses (a removed access still
  accepted) for up to `caching:accessMaxAgeSeconds`. The restore now sends the workers the same cache
  invalidation as an account deletion, for every account it wrote (kept or rolled back), and prints
  `Caches: the running core's workers were told ...`. When the pub/sub broker (`tcpBroker.port`) does not answer,
  or no core is connected to it, it prints a warning instead: if the core's API is running, restart it.

### Administration portal: public settings route, `portal` in service info

- **`GET /system/portal/settings`** (no authentication, nothing secret): what the administration portal shows on this
  platform, `{ contract, spaces, modules: { disabled, order } }`. `contract` is the portal contract this core
  implements (an integer); the rest comes from new optional keys: `portal.spaces` (default `[admin, developer]`),
  `portal.modules.disabled` and `portal.modules.order` (module ids, default `[]`). Changing them needs no rebuild of
  the portal. A call with an `Origin` follows the `/system` origin rule (the core's own origin, the portal's, or
  `portal.cors.allowedOrigins`).
- **Service info** (`/service/info`, `/reg/service/info`) carries `portal: { contract, url }` when a portal is
  configured: `portal.site` naming a hosted site (the address comes from the topology: `<publicUrl>/<site>/` in
  dnsLess, `https://<site>.<dns.domain>/` otherwise), or the new key `portal.url`, the address of a portal hosted
  outside the platform (its origin is then accepted by the `/system` origin rule; published in one form, lower-case
  host with a path). Absent otherwise; an explicit `service.portal` wins. **With `portal.url`, add
  `pryv-platform-portal@<its origin>` to `auth.trustedApps`**: the portal signs in with that app id, and only the
  install wizard's `portal.site` entry adds it for you.
- **Behaviour change:** `GET /system/admin/portal/context`: `core.url` is now given in the same form as
  `GET /system/admin/cores` (the core's URL with a trailing slash, **an empty string when the core knows no
  address**); it was `core.url` from the configuration as is (without the slash, or `null`).
- Boot and `bin/check-config.js` refuse an unknown space, an empty or repeated space list, a malformed module id, a
  `portal.url` that is not an absolute http(s) address, and `portal.url` set together with `portal.site`.
- `bin/check-config.js` warns, in dnsLess, when the portal shares the platform's origin with other hosted sites:
  their pages can read the administrator session the portal keeps in that origin's `sessionStorage`. Host there
  only sites you would trust with it, or use the DNS topology (each site on its own origin). It also warns when
  `portal.url` or an origin of `portal.cors.allowedOrigins` uses `http:` on another host than a loopback address
  (administrator sessions would travel in clear).
- **Behaviour change, hosted sites with `proxy:`**: an upstream redirect (`Location`) that leaves the upstream base
  (another origin, credentials in the URL, or a path outside the configured base) now answers **502** instead of
  being passed to the visitor unchanged, so a site never sends its visitors off the platform's name (e.g. when the
  upstream host moves to another domain). **Check your proxied sites** if their upstream legitimately redirects
  elsewhere (a custom domain, a moved page): point `proxy:` at the final address. Redirects inside the base are
  rewritten to the site's address as before, relative ones included; a double slash after the base stays a path of
  the site.
- Install wizard: the portal published on GitHub Pages is now one build per version
  (`https://pryv.github.io/app-web-platform-portal/<version>/`) that works under any site name, in both topologies
  (the warning about a custom build for another site name in dnsLess is gone); and the wizard adds
  `pryv-platform-portal@<portal origin>` to `auth.trustedApps` when it writes the portal entry, so the portal can
  sign in.

## 2.0.0-rc.91 - 2026-11-27

### Operators: the reference nginx vhost throttles every spelling of the OAuth endpoints

- `docs/nginx-ingress-sample.conf` matched `/oauth2/token` and `/oauth2/authorize` with exact, case-sensitive
  locations, while the core accepts any letter case and a trailing slash: `/OAuth2/token` or `/oauth2/token/` reached
  the core through `location /`, outside the OAuth rate limits. The locations are now case-insensitive with an optional
  trailing slash, and `/oauth2/introspect` and `/oauth2/revoke` (which check the client secret) share the token
  endpoint's zone. If you copied the sample, update your copy. The header links the full rate-limiting recipe.

### Configuration: the same platform digest with or without `--config`

- `auth.sessionMaxAge` (14 days) and `auth.passwordResetRequestMaxAge` (1 hour) are now set in `default-config.yml`
  instead of `production-config.yml`, with the same values. A core started with `--config` (which skips
  `production-config.yml`) used to leave both unset: the storage engines applied the same lifetimes, but
  `GET /system/admin/config/effective?digest=true` gave that core a different platform digest from a core started
  without `--config`, a false drift alarm. Its platform digest now changes once, to the value the other cores report.
  Session and reset lifetimes do not change.

### Install wizard: profiles, host checks, cluster start or join, PaaS mode, administration portal

- **`init --profile=<name>`**: canned answers for a common install, from `bin/init.profiles/<name>.yml`: `dev`,
  `ci`, `production-dnsless`, `production-subdomains`. Add a file there for your own. Precedence: `--config-from`
  file, then `PRYV_INIT_<KEY>` variables, then the profile, then the default (or the prompt).
  `init --profile=dev --non-interactive` writes a working local configuration without a single question.
- **`init --diagnose`**: checks the host and writes nothing: config and data folders, whether the DNS and HTTP(S)
  ports are free (with the systemd-resolved fix when port 53 is taken), the domain's NS delegation at its parent
  zone and UDP/53 reachability. It reads the existing `pryv-config.yml`, or the answers when there is none. Exit 1
  when a problem is found.
- **New platform or joining a cluster** (subdomain topology; a dnsLess install is single-core and is not asked):
  `new` (the default) also makes the core the holder of the cluster CA, as `bin/bootstrap.js init-ca-holder` does.
  The CA, the join-token store and the core's Raft node certificate go under `data/cluster/`, and the config names
  them (`cluster.ca.path`, `cluster.tokens.path`, `storages.engines.rqlite.tls`): back up `data/cluster/ca/`.
  `join` writes nothing and prints the bootstrap-bundle procedure instead.
- **`init --inside-paas`** (Dokku and similar): dnsLess and TLS `none` are imposed, the port tests of `--diagnose`
  are skipped, and with a `DATABASE_URL` set PostgreSQL is offered first and no connection settings are written (the
  core already reads `DATABASE_URL` at boot). The URL is checked, never printed nor written.
- **Administration portal entry on new installs** (`portal.mode`: `pages` by default, `static` or `none`): `pages`
  writes `hostedSites.admin` as a proxy to the portal build published on GitHub Pages for this core release, with a
  Content-Security-Policy the core adds on the site, and `portal.site: admin`. The portal is then served at
  `<publicUrl>/admin/` (dnsLess) or `https://admin.<domain>/`. `static` serves an unpacked build from a folder
  (custom builds, air-gapped platforms). The name is a reserved username; `portal.site` picks another one. Nothing
  changes for an existing configuration: the entry is written only by the wizard.
- **Fix: a subdomain install now writes `core.id: core`.** Before, the id stayed at its default `single`, so the core
  derived its own URL as `https://single.<domain>` (used for the OAuth issuer, certificates and calls between
  cores) while the wizard announced, and the first boot published in DNS, `core.<domain>`. Existing platforms: do
  not change `core.id` on a running core (accounts are mapped to their core by this id); this only affects new
  installs.
- Unchanged: the answers of an existing scripted install give the same files as before, plus the portal entry
  (answer `portal.mode: none` to leave it out), plus `core.id` and the cluster CA files on a new subdomain platform.

### OAuth: registration modes, validation levels and badges

- **`oauth.clientRegistration.mode: delegated`** next to `curated` (still the default, unchanged behaviour): Pryv
  accounts may also register registry clients (`origin: developer`, owned by the account), under the operator's
  policy. The registration by a developer comes with a later release (the developer API); this release carries the
  mode, the policy and the badges. `mode: open` (anonymous RFC 7591 registration) and any other value are now refused
  at boot and by `bin/check-config.js` (the documentation already said so; nothing enforced it). `delegated` needs an
  OAuth extension. New keys: `oauth.clientRegistration.whoMayRegister` (`validatedPublishers` by default, or
  `anyAccount`, which logs a warning) and `oauth.clientRegistration.levels.{nonValidated,publisherValidated,
  appValidated}.{consent: allow | testers | refuse, scopeTemplate, maxGrants (1 to 100 000)}`. Absent, everything is
  allowed as before; a block with a problem is refused at boot and read anywhere else as "every level refused".
  While the mode is `curated`, a client a developer registered is not served (authorize, consent and refresh
  refused, `developer-clients-not-served`); its row and grants are kept.
- **Validation level of every registry client**, decided by the server: `appValidated` for a client the operator
  registered, or a developer's client whose app review stands; `publisherValidated` for a developer's client whose
  owner is a validated publisher (platform row `dev-publisher/<userId>`; its display name is answered only once
  validated), or a metadata-document client under `allowList` whose host is listed and not denied; `nonValidated`
  otherwise (a metadata-document client under `any` included).
- **`POST /oauth2/authorize/offer`** answers `client.validation = { level, publisher?: { name?, validated },
  validatedAt? }` for every registry client, and `client.origin: "developer"` for a developer's client. Additive,
  and answered in every mode, `curated` included (an operator's client is `appValidated`).
- **Access stamp**: `clientData.oauth.client` gains `validation: { level }` (the level at the consent on the grant,
  at the minting or refresh on a session), and a developer's client is stamped `origin: "developer"`. Additive and
  written in every mode, `curated` included: existing grants are stamped again (with the level) at their next
  consent, existing sessions at their next refresh.
- **Policies**: `consent: refuse` redirects `/oauth2/authorize` back with `unauthorized_client`, refuses the
  consent (`403 access_denied`, `reason: client-not-validated`) and **also refuses the refresh of grants already
  given** (`400 unauthorized_client`; the refresh token is kept, an `unvalidate` into a refused level included). At
  the consent, `403 access_denied` with `reason` `client-testers-only` (`testers`: only the client's owner account
  for now; a client without an owner has no testers) or `client-grant-limit` (`maxGrants`: an approximate count of
  the accounts reached, reserved before the consent is written), and `400 invalid_scope` with `reason:
  client-scope-template` (`scopeTemplate`: the permissions the request resolved to must fit the level's template;
  `openid` and `offline_access` are not restricted by it). `testers`, `scopeTemplate` and `maxGrants` gate new
  consents only. `oauth.consent.granted` and `oauth.consent.refused` audit rows carry `validationLevel`.
- **Client rows** accept `origin: operator | metadata-document | developer` (absent reads as `operator`),
  `owner: { userId }` (developer's clients only) and `validation.app = { v, at, by, digest }`: the app review,
  versioned. Version 1 covers the vetted fields, the display identity, `allowInsecureRedirect`, `subjectType`,
  `maxEntries`, `dpopBoundAccessTokens`, `tokenResponseExtras`, `applicationType`, `kind`, `cmcOffers` and the owner;
  a change of any of them drops the App Validated level.
- **`bin/oauth-client.js`**: `show` and `list` print the origin, owner and level, and `show` the review digest of a
  developer's client. **Possible break for scripts parsing `list`:** every line ends with two more columns (the
  origin, `owner:<userId>` for a developer's client, and the level). `validate <clientId> --digest <digest>` records
  the app review of the row `show` printed (refused when it changed since), `unvalidate <clientId>` withdraws it;
  `purge-grants` and `revoke` give back the accounts counted against `maxGrants`. See `docs/oauth2.md` § 2 and § 3b.

### Configuration, BREAKING: the mail switches are flat booleans

- **BREAKING: `services.email.enabled` is a boolean, and each mail has its own `services.email.send...` switch.**
  The switches that lived under `services.email.enabled` (`welcome`, `resetPassword`, `verifyEmail`, `mfaChange`,
  `externalIdReleased` and the three `accountDeletion...`) are now keys of
  `services.email` itself, named `send` + the former name: `sendWelcome`, `sendResetPassword`, `sendVerifyEmail`,
  and so on. All default to `true`, as before. `services.email.enabled: false` still turns every mail off, whatever
  the `send...` keys say; `true` (the default) leaves each mail to its own switch.
- **A core whose configuration still holds the former shape does not start.** If `services.email.enabled` is an
  object in any configuration source (the override file, a host or bootstrap file, an environment variable such as
  `services__email__enabled__welcome`), the core stops at boot and names every key found with its replacement. It is
  refused rather than read, so that a mail you switched off is never sent again because of the upgrade.
  `bin/check-config.js` reports the same before you deploy.
- A switch that is set to something other than `true` or `false` (an empty `enabled:`, a quoted `'false'`) is
  refused at boot as well; it used to count as "on".
- Nothing changes for a deployment that never set `services.email.enabled`, or set it to `true` or `false`. A
  configuration generated by the install wizard with mail configured does hold the former shape (the wizard wrote
  `enabled: { resetPassword, welcome, verifyEmail }`): migrate it too.
- **Rolling back:** a former release ignores the `send...` keys and reads `enabled: true` as "every mail on", so roll
  the configuration back together with the image, or mails you switched off are sent again.
- Migration guide (before/after example, the 8 keys, environment variables, the boot message, rolling back):
  [MIGRATION-services-email-enabled.md](./MIGRATION-services-email-enabled.md).

### Audit: the deletion and the restore of an account are recorded in its trail

- **With `audit.onUserDelete: keep`, the trail kept after an account's erasure now ends with a record of the
  deletion.** The server writes `account.deleted` (type `audit-log/account`) in the account's own trail before it
  removes any of the account's data, whatever erases the account: its holder or an administrator
  (`DELETE /users/:username`), the auto-deletion sweep, the completion of an unfinished erasure,
  `bin/erasures.js --replay`, the repair of an unfinished registration (`bin/reconcile-user-cores.js`), the
  roll-back of an account whose creation failed. `content.source.name` says who: `holder`, `admin`,
  `auto-deletion`, `ledger-replay` or `system` (`unknown` for an erasure recorded without its cause).
  `content.record.trigger` is the word the erasure ledger keeps (`holder`, `admin`, `date`, `inactivity`,
  `ledger-replay`, `unfinished-registration`, `system`, `unknown`). For a deletion by the
  holder the record also holds the client address (`content.source.ip`, left out when unknown) and the personal
  access that asked (`content.record.accessId`, and that access's stream), as `account.created` does for a
  registration; an administrator's address is never recorded. Ids and fixed words only: no username, no address of
  the account, no text. The sweep's own record (`account.autoDeletion.erase`) is still written, before it. With
  `audit.onUserDelete: erase` (the default) nothing is written: the trail goes with the account. A record that
  cannot be written is counted as a lost audit record and does not stop the erasure; one whose write has no answer
  within 10 seconds counts as lost too, and the erasure goes on (the same bound applies to the sweep's own record).
  The trail of an erased account stays open under `keep`, so the record of a call that was in flight can follow it.
- Under `keep`, the roll-back of an account whose creation failed (a delegated account) leaves a trail too, as
  before: it now reads `account.created` then `account.deleted`, for an account that was never usable.
- **The sweep's `account.autoDeletion.erase` record no longer holds the username** (`content.record.username`): it is
  written only under `keep`, where it outlives the account. The account's id, the trigger, the schedule and the
  notices stay; the log lines of the sweep still name the account for the operator.
- **A restored account has a record of its restore.** `bin/backup.js --restore` writes `account.restored` (type
  `audit-log/account`) in the trail of each account it restores and keeps, after the records the backup held (an
  account rolled back by `--verify-integrity` gets none). `content.source.name` is `backup`;
  `content.record.backupDate` is the date (UTC, `YYYY-MM-DD`) of the backup's data for that account, left out when
  the backup does not say; `content.record.target` is `new`, or `existing` when the restore replaced an account of
  the core (`--overwrite`); `content.record.afterErasure` is `completed` when the account had been erased after the
  backup (`--restore-erased`), `unfinished` when the restore withdrew an erasure that had stopped, and absent
  otherwise. Accounts loaded from a v1 migration archive get the record too (they are restored from a backup). A
  subject's own restore through the API (`pryv-account-backup`) is a series of calls, each audited as a call: it
  writes no `account.restored`. A restore stopped by a failure after an account's data was restored (its platform
  rows, its aliases) keeps that account, and writes its record. A record that cannot be written does not fail the
  restore.
- **With `audit.onUserDelete: keep`, a restore keeps the audit trail it finds.** A restore with `--overwrite`, the
  roll-back of a restore (`--verify-integrity`) and the cleanup of a restore that failed no longer remove the
  account's audit trail: the records written since the backup, and those of an erasure (`account.deleted`), stay,
  and the backup's records the trail lacks are added. A restore of a kept trail therefore reads `account.deleted`,
  then `account.restored`. With `erase` (the default) nothing changes: an overwrite replaces the trail with the
  backup's. A roll-back under `keep` of an account that had a trail on the core before the restore leaves the
  records the restore added to it from the backup. When the account had no trail before the restore (a new core, a
  remapped id, an account erased under `erase`) and the roll-back or the cleanup removes the account, the trail the
  restore created goes with it: it held the backup's records only, under an id that is no account of the core.
- **A restore under another user id (`remapUserId`) onto the id of an erased account is refused** without
  `--restore-erased`, as the restore of an account erased after its backup is: the erasure ledger is now read by the
  target id too, so a backup is no longer merged into the kept trail of the erased account that held that id. With
  `--restore-erased` the restore goes on and that id's erasure record is marked restored.
- **The import of audit records skips the ids already there on SQLite too**, as it did on PostgreSQL: a restore onto
  an existing trail used to stop importing the backup's records at the first one already there (a warning, the
  rest not imported).
- **Audit filters that list methods one by one do not include `account.deleted` and `account.restored` until you add
  them; `account.all` and `all` do.** The breach-scope report lists both without counting them as calls (a holder's
  deletion under the personal access that asked); the audit summary counts `account.deleted` as a write and
  `account.restored` as other.
- The erasure ledger's `stepsCompleted` and the record of an erasure in progress list one more step,
  `recordAccountDeleted` (listed whether or not a record was written).
- The type's description in the event-type catalogue covers the three actions, and drops the username of
  `account.autoDeletion.erase`, from data-types 1.4.0.

### Operators: `bin/migrate-platform.js` copies every platform row

- Moving the platform data between rqlite and PostgreSQL (`bin/migrate-platform.js`) copied the user fields,
  user-core map, core infos, DNS records, ACME account, certificates, observability values, mail templates and
  invitation tokens, but no other platform row. After an engine switch, the OAuth clients, their revocation lists
  and the OAuth grants (refresh tokens, sessions, pending codes), the erasure ledger, the access index used by
  `GET /system/accesses/:accessId`, the external-id namespaces and ids, and the send budgets and throttles were
  gone. The tool now copies every row of the platform table, keys and values exactly as stored, expired TTL rows
  included (the periodic sweeps of the new engine remove them), and reports a count per row family
  (`platform rows oauth-client/`, `platform rows ext-id/`, ...). Without `--force`, it now refuses a target that
  holds any platform row (it only looked at user fields), names the families found with their counts, and still
  accepts a target that holds only the schema marker its engine writes for itself (that marker is not copied
  either); `--dry-run` never refuses, as before.

### Platform setup and administrators: setup code, built-in setup page, administrator sessions, roles

Guide: `docs/setup-and-administrators.md`.

- **Setup state and setup code.** A fresh platform waits for its first administrator: its first core prints a
  one-time setup code at boot (once, in a marked block of stdout, and in `setup-code.txt` next to the config file,
  mode 0600). Only its SHA-256 is kept in the platform store; a restart keeps it valid. Past 10 tries per 15
  minutes on a core, redeeming answers 429 (the code stays valid). **An existing platform upgraded to this release
  is recorded as set up at its first boot: no code, no change to admin-key calls.**
- **BREAKING for fresh installs only: registration is closed until setup is finished**
  (`setup.registrationWhilePending: closed`, the default; `POST /users` answers 403 meanwhile, except the first
  administrator's account through the setup session). An install provisioned by automation finishes setup with the
  admin key and no administrator: `POST /system/setup/finish` (admin key) or `node bin/admin.js setup finish`, then
  gives the first administrator a claim code; or sets `setup.registrationWhilePending: open`.
- **Built-in setup page `GET /system/setup/`** on every core, host name and the bare IP, with no dependency on
  hosted sites, DNS, certificates or outbound access: code, checks, sign in or create the first administrator,
  TOTP when MFA is on, finish. Strict Content-Security-Policy, `cache-control: no-store`, 404 once setup is done.
  It signs in with the app id `pryv-setup-page`, accepted from the core's own origin with a valid setup session
  while setup is pending, whatever `auth.trustedApps` says.
- **New routes**: `GET /system/setup/status`, `GET /system/setup/checks`, `POST /system/setup/session`,
  `POST /system/setup/first-admin`, `POST /system/setup/finish`, `POST /system/admin/setup/code`,
  `POST|GET|DELETE /system/admin/session`, `POST /system/admin/session/renew`,
  `POST /system/admin/session/step-up`, `POST /system/admin/claim-codes`, `POST /system/admin/roles/claim`,
  `GET /system/admin/roles`, `DELETE /system/admin/roles/:userId`, `GET /system/admin/portal/context`. Method ids
  `system.setup.*`, `system.adminSession.*`, `system.claimCodes.create`, `system.roles.*`,
  `system.portalContext.get`; the acts are audited.
- **Administrator sessions**: `Authorization: AdminSession <token>`, opened on the account's home core from a
  personal token (with the second factor of the sign-in when MFA is on), accepted by every core, checked against
  the account's role on each request. Sensitive acts need a recent second factor (step-up). Every existing
  `/system` route accepts an administrator session holding its permission, beside the admin key.
- **Roles and claim codes**: role `owner` at scope `platform`. A one-time claim code (`bin/admin.js claim-code`,
  `POST /system/admin/claim-codes` with the admin key or an owner's session, not the setup session) gives the role
  to whoever claims it signed in with a personal token (an app or shared token opens nothing). The last lasting
  owner grant cannot be revoked: 400 `invalid-operation` with `data.id: last-owner`; its holder cannot delete that
  account with its own token either (same answer). Deleting an account deletes its role. A session opened before a
  revocation stays refused when the account gets a role again.
- **Origin rule on `/system`**: a call with an `Origin` that is not authenticated by the admin key is accepted only
  from the core's own origin, the portal's or `portal.cors.allowedOrigins`, with CORS for that origin only.
  Admin-key calls and calls without `Origin` are unchanged.
- **Break-glass admin key** (opt-in): `auth.adminAccessKeyScope: break-glass` limits the admin key to the
  break-glass `/system` routes (calls between cores, setup code, claim codes, role listing and revocation, status);
  an unlisted `/system` path is refused, and outside `/system` the key no longer deletes accounts
  (`DELETE /users/:username`) nor reaches `/reg/records` and `/reg/admin/*` (the previews cache clean-up keeps it).
  Default `full`: unchanged.
- **New config keys**: `portal.site`, `portal.cors.allowedOrigins`, `setup.codeTtlHours`, `setup.codeHash`,
  `setup.printCode`, `setup.registrationWhilePending` (`closed` by default: registration waits for setup, except the
  first administrator's account), `auth.adminAccessKeyScope`, `admin.session.ttlMinutes`,
  `admin.session.stepUpMinutes`, `admin.session.requireMfa`. Checked at boot and by `bin/check-config.js`.
- **`bin/admin.js`**: `setup-code [--new | --hash [<code>]]`, `setup finish`, `claim-code`, `roles list`,
  `roles revoke [--force]`, `sessions revoke`, on the platform store directly; each act writes one line (never a
  code) to the audit syslog channel when `audit.syslog.active`.
- **Install wizard**: "Next steps" names the setup page and where the code appears; `--setup-code-hash=<sha256>`
  (answer key `setup.codeHash`) writes the hash of a code chosen by the deployer, so the first boot prints none.

## 2.0.0-rc.90 - 2026-11-26

### Multi-core: a platform read without an answer is no longer "not found"

- **During a platform leader change, reads wait, then answer 503.** While the rqlite leader changes, a
  platform read (core list, DNS records, invitation tokens, OAuth clients and codes, access states,
  certificates, mail templates, the read-back of a unique name) could get no answer and was then taken for
  "no row": a valid invitation or OAuth code read as invalid, a reserved name as taken, a held certificate as
  missing, a revoked client as not revoked, a core as unknown. Such a read is now sent again every 100 ms for
  3 seconds (a leader change usually takes 1 to 2 seconds; the wait bounds the new attempts, an attempt in
  progress is not cut short); still without an answer, the call answers **503 `api-unavailable` with
  `Retry-After: 2`** instead of acting on an absence: API methods, the routing of `/{username}/*` requests,
  the `/reg/*` routes and the adapter ingress alike. The same holds when the core cannot reach its local
  `rqlited`. The OAuth endpoints answer 503 `temporarily_unavailable` with `Retry-After` in that case, and
  `POST /oauth2/revoke` no longer answers 200 when it could not read the core list. The embedded DNS answers
  SERVFAIL (no SOA, nothing a resolver keeps as a negative answer) and its periodic refresh keeps the records
  it holds; a DNS server that starts without an answer retries every second and answers SERVFAIL, not
  NXDOMAIN, for a name it cannot place until it has read its records. After one read waited the full time in
  vain, the next reads of that process fail at once until one is answered again, so a long outage does not hold
  every request for 3 seconds; requests already waiting when the outage starts each wait their full time, and
  each server process (API worker, master) waits once.
- A platform write the cluster did not carry out (see "Bundled rqlite 10.7.5" below) also answers 503
  `api-unavailable` with `Retry-After: 2` (was 500).
- New configuration key `storages.engines.rqlite.readWaitMs` (default 3000; 0 = one attempt): how long a read
  without an answer is sent again before it fails.

### Multi-core: a registration for a hosting no core serves is refused

- `POST /users` (and `/reg/user`) with a `hosting` that no available core serves created the account on the
  core that received the request, whatever its hosting (cores of different hostings may fall under different
  rules). It is now refused with **400 `invalid-parameters-format`**, `data: { param: 'hosting', reason }`,
  `reason` being `hosting-unknown` (no core has this hosting) or `hosting-unavailable` (its cores take no new
  account), before anything is reserved. A registration without a hosting is placed as before. Hostings are
  the keys `auth.hostings` (`GET /reg/hostings`) lists: a core without `core:hosting` is the hosting `default`,
  and without a `hostings` configuration the only key listed, `default`, stands for any core (so the key
  lib-js picks for `hosting: 'auto'` keeps working).

### Errors: changed id, `unsupported-operation` (501) instead of `api-unavailable`

- **Changed id.** An operation a data store does not support (e.g. creating a stream in a store without streams, changing or
  deleting a read-only account event) answered HTTP 501 with the id `api-unavailable`. The id is now
  `unsupported-operation`, as the error catalogue lists it; the status stays 501. A client that keys on
  `api-unavailable` with a 501 should accept `unsupported-operation`.

### OAuth: the session of an authorization code that expired unexchanged is removed like any other

- The periodic sweep removes the session pre-minted at `/oauth2/authorize/accept` when its authorization code
  expired without being exchanged. It now removes it as a failed code exchange does: the breach-scope index
  (`GET /system/accesses/:accessId`) keeps the access marked deleted (it was left there as a live access), the
  session's alias stops routing when no other access of the account holds it, and the account's socket clients
  get the accesses-changed notification. Still not recorded in the account's audit trail.

### Data stores: the error ids of a store that resolves its own `@pryv/datastore`

- A custom data store that resolves its own copy of `@pryv/datastore` (its own `node_modules`) throws that copy's
  errors, which the core answered `unexpected-error` (500). They are now answered as with the core's copy:
  `unknown-resource` (404), `item-already-exists` (409), `invalid-item-id` and `invalid-request-structure` (400),
  and an unsupported operation as the core's copy answers it, `unsupported-operation` (501). The core recognises them by the mark
  `Symbol.for('@pryv/datastore:error')` of newer copies of the package, or by their class name
  (`PryvDataStoreError`) for older ones. An `unexpected-error` from a store, or an id the package does not define,
  is still answered `unexpected-error`.

### Audit: the creation of an account is the first record of its trail

- **An account created on a core now has a record of its creation in its own audit trail.** The creating call
  (`auth.register`, `system.createUser`) is audited without a user, so a registration left nothing in the trail of
  the account it made, and the first personal access had no record of its creation. The server now writes
  `account.created` (type `audit-log/account`) in the new account's trail once the account exists, for a
  registration (`POST /users`, `/reg/users`, the legacy `/reg/user`), `system.createUser` and
  `delegations.createAccount`. `content.source.name` says how: `registration`, `system` or `delegation`.
  `content.source.ip` is the client address, for a registration only (the account holder's own, as on the trail's
  later call rows; left out when unknown); an administrator's or a delegate's address is never recorded.
  `content.record` names the personal access made with the account (`accessId`, `accessType: 'personal'`) and the
  record carries that access's stream, when one was made (not for `delegations.createAccount`, nor for
  `system.createUser` without `appId`). Ids and fixed words only: no username, address, password, token, app id,
  invitation or custom field. A registration forwarded to another core is recorded on the core that creates the
  account, with the client address the landing core saw (left out when the landing core did not know it; never the
  landing core's own address). The type is not in the event-type catalogue of this release (`service.eventTypes`
  lists it from data-types 1.4.0). A refused registration leaves no record; a record that
  cannot be written is counted as a lost audit record and does not fail the creation. Accounts created before this
  release have no such record.
- **Audit filters that list methods one by one do not include `account.created` until you add it; `account.all`
  and `all` do.** The breach-scope report lists the record without counting it as a call of the access; the audit
  summary counts it as a write.

### Audit filter: a group must be a whole name

- An `audit.syslog.filter` / `audit.storage.filter` entry `<group>.all` whose group is only the start of a method
  family (`a.all`, `event.all`) or a method without a family (`callBatch.all`) selected nothing and only got a boot
  warning. It now refuses the boot, like an aggregate naming no family (`something.all`). Write the whole group name
  (`accesses.all`, `events.all`).

### Event types: an answer that is no list does not count as loaded

- `service.eventTypes`: a JSON answer without a `types` object (an error page in JSON, the hierarchical file)
  was taken for a loaded catalogue, so the core stopped refusing unknown event types although its catalogue
  had never loaded. It is now a failed load: the core stays degraded, retries, and
  `GET /system/event-types-status` says why. A deployment whose `service.eventTypes` points at such a file
  must point it at a flat list (`flat.json` or `flat.min.json`).

### Cross-account consent: a second accept on the same scope replaces the first

- **One relationship per counterparty and scope stream.** When a person accepts a second invite on the same scope
  stream from the same requester, the latest accept replaces the first instead of leaving two live grants. On the
  person's core, the earlier grant is deleted (with the accesses made through it) once the requester's core has taken
  the new one, and its `consent/accept-cmc` records `withdrawal.by: 'replaced'` with
  `withdrawal.replacedBy: { acceptEventId, accessId }` of the newer accept. On the requester's core the earlier
  invite reads `revoked` with `replacedBy: { inviteEventId }` (the same `backChannelAccessId` stays on both
  invites), and the member accesses made through the earlier grant are deleted through it. No revoke notice is
  exchanged for the earlier grant. Changing the terms of a relationship is therefore one new invite on the same scope.
- A retry never restores the older consent. On the requester's core, an accept it received before a newer one for
  the same relationship and retries later is refused with `cmc-incoming-accept-superseded`. On the person's core, a
  queued retry of an accept is refused with `cmc-accept-withdrawn` (on the person's accept trigger, not retried)
  when the person accepted again since for the same requester and scope, or when the consent ended meanwhile (its
  accept carries `withdrawal`, or the person deleted it): nothing is minted or delivered again. A retry of an accept
  the requester already took completes without a new delivery.
- A retried accept delivery that the requester's core refuses for good (link invalidated, consumed or expired since,
  destination refused) no longer deletes a consent grant the requester already paired: the working relationship is
  kept. Before, any such refusal other than "consumed" or "already accepted" rolled the grant back.
- The back-channel delivery that follows an accept is now retried by the retry loop when the person's core cannot be
  reached, instead of being lost.
- **Group accounts.** The offboarding record (`consent/member-revoke-cmc`) reports a member access `residual` rather
  than `absent` when the patient's core did not confirm it gone: a refusal (`peer-rejected`) is no longer overturned
  by the access being absent from the grant's list, a grant that no longer authenticates is `residual` /
  `grant-gone`, an access made through an earlier grant of the patient is `residual` / `grant-replaced`, and an
  access recorded before this release whose relationship the patient ended is `residual` / `grant-unknown` until its
  expiry (each is bounded by the access's expiry), and an access the ledger no longer lists is checked before it is
  reported.
  A member asking again after the patient accepted twice gets an access through the current grant; when an access of
  the earlier grant still holds the name, the new one is named `<name>-<8 hex characters>`.
- **Group accounts.** Without `content.scopeStreamId`, `consent/member-access-cmc` now takes the relationship on the
  trigger's stream first, and the newest one under it only when there is none.
- A membership joined twice on the same team is handled the same way: the earlier membership access is deleted and
  its member accesses swept when the newer one is completed.

### CMC: a personal token's `events.update` of a CMC event is validated like its create

- `events.update` by a personal token of a CMC event (`consent/request-cmc`, scope requests and updates, accepts, and
  every other CMC type) skipped the CMC content validation, so an offer could be changed to hold content its create
  would refuse (an unknown feature permission name, a malformed request). The merged event is now judged as the
  create would judge it (`400`, `cmc-invalid-event-content`), when the update changes the content, the type or the
  streams. An update that leaves them as they are (description, tags, trashed, the content sent back unchanged) is
  not judged, so an event stored before a rule was tightened can still be edited otherwise. Not marked as breaking:
  only writes the create already refuses are refused; app and shared accesses are unchanged.

### Accesses: feature permission names are a closed set; a bare account-field name no longer creates a stream

- **BREAKING: an unknown feature permission name is refused.** The names are `selfRevoke`, `secretSharing`,
  `webhooks`, `accessCreation` and `selfAudit`. Until now any other name (a typo such as `webhook`) was accepted from
  a personal token and from consent offers, stored, and had no effect. It is now refused where permissions are
  submitted: `accesses.create`, `accesses.update` and `accesses.checkApp` (`400 invalid-parameters-format`, the
  message names the entry and the known names, `data.feature` and `data.knownFeatures` give them too),
  `POST /reg/access` (`400 invalid-parameters`), a `consent/request-cmc` offer written by the requester and the
  `newPermissions` of a `consent/scope-request-cmc` or `consent/scope-update-cmc` written by the account's own
  accesses (`cmc-invalid-event-content`), and the permissions an OAuth scope grammar returns (`invalid_scope`).
- Stored data is not touched: an access or an offer that already holds an unknown name keeps working and is read
  back as it is. Such an offer can still be accepted, and what a core of an older version delivers (an offer to the
  inbox, a scope request or update through its relationship access) is still received. `accesses.update` keeps an
  unknown name the access already holds (its permissions can be written back as read, and its setting can change);
  it refuses a new one, and a name once dropped cannot be added back. An OAuth re-authorization keeps such a name on
  the grant; a grant made anew after a change of subject mode leaves it out.
- **BREAKING: `accesses.create`, `accesses.update` and `accesses.checkApp` refuse a permission that would create a
  stream named like an account field.** A permission such as `{ "streamId": "email", "level": "read",
  "defaultName": "Email" }` used to create an ordinary, empty stream `email` that looked right on the consent screen
  and never held the account's address. When the id is the name of an account field of the platform (hidden fields
  included), carries no prefix (or the `:local:` one), has a `defaultName` and no such stream exists, a personal
  token now gets `400 invalid-operation`, with `data.param` (the id) and `data.accountStreamId` (the account field's
  id, e.g. `:system:email`). The error id is the generic `invalid-operation`: this refusal is recognised by
  `data.accountStreamId` (present on it only) and by its message ("This stream id is the name of an account field,
  without its prefix: ..."). Nothing is created, the other entries' streams included.
- Not refused: the same id when the stream already exists (trashed included: it is untrashed, as before), a
  permission without `defaultName`, an access created by an app token (it creates no stream), and a stream created
  with `streams.create`. An application that really wants an ordinary stream with such an id needs the stream to
  exist first, or another id. Known limit: the name of the account root itself (`account`) is not an account field
  and is not guarded.

### Bundled rqlite 10.7.5

- The bundled rqlite is 10.7.5 (was 10.6.0; SQLite 3.54.1, built with the patched Go toolchain and `x/net`
  0.63.0). No data-directory step from 10.5.1 or 10.6.0: upgrade the followers first and the leader last; a
  node can go back to them on the same data directory (INSTALL.md, "Upgrading the bundled rqlite"). Native installs:
  `storages/engines/rqlite/scripts/setup` pins 10.7.5 and never replaces an existing binary, so replace
  `bin-ext/rqlited` yourself while the core is stopped.
- rqlite security fixes: a malformed inter-node request from a host that reaches the Raft port without the
  cluster's certificate could stop `rqlited` when Raft TLS is off (10.6.4, GHSA-f4f3-px5g-gm4x); a query can
  no longer open another database file (10.6.3, GHSA-j62w-8865-2h7x). A core whose Raft port uses mutual TLS
  and whose HTTP API listens on loopback, the defaults of a multi-core platform, exposes neither to the
  network. The other rqlite advisories of these releases concern its authentication file, which a core
  does not use.
- **Multi-core: a platform write the cluster did not carry out is an error.** While the leader restarts, a
  follower can answer a forwarded write with HTTP 200, an error and no result. The server took that for a
  success, so the write (a unique name, a routing row, a token, a revocation) was lost without any sign. The
  call now fails (503, see "a platform read without an answer" above), and is not sent again. A process that starts while the cluster
  elects its leader waits for it, up to 15 seconds; with no leader by then it does not start (before, it
  could start with its first platform writes lost, or fail at once).
- Multi-core: a request a follower forwards to the leader is sent once (10.6.0 sent it again after a
  failure, so a write whose answer was lost could be applied twice), and a join that would change a
  member's role is refused unless the member was removed first (the documented way).

### Account: addresses an account may try per hour (on by default)

- `account.update` says whether another account holds an address (`item-already-exists` on `emails.add` or a changed
  `email`). An account may ask about 30 addresses an hour, held or not (per core); past it the call answers
  `429 too-many-attempts` with `data.reason: 'account-email-lookups'` and `retryAfterSeconds`. The public email lookups
  already had a budget.

### Audit: in-process calls, erased accounts, telemetry at stop

- **API calls the server makes for a flow are in the audit trail.** A delivery to an account of the same
  core (`events.create`, source `local-delivery`), the one-time secret of a credential hand-off or of a
  third-party sign-in (`sharedSecrets.create`, sources `credential-handoff` and `sso`) and the writes of an
  OAuth consent (`events.create`, `accesses.create`, `accesses.update`, `streams.create`, source `oauth2`)
  left no record. They now leave the record the same call leaves over HTTP, success or refusal, without
  `source.ip` (no client connection made the call). The lookups the server makes for itself during
  these flows are not recorded.
- **Access changes the server makes are in the audit trail.** An app or shared access created, changed
  (permissions, expiry) or deleted outside an `accesses.*` call now leaves a record in the account's trail:
  `accesses.created`, `accesses.changed` or `accesses.deleted` (type `audit-log/access`). `content.record`
  names the access (`accessId`, `accessType`, `kind`), what was deleted with it (`related`), what changed
  (`changed`), why (`cause`), the access of the account that asked where one is known (`by`), and
  `content.source.name` the part of the server: `oauth2`, `cmc`, `delegation`, `account`, `operator-cli`.
  Covers consent grants and their withdrawal, the collapse of an OAuth chain, sessions and accesses re-cut
  or removed when their grant changes, grants withdrawn with an address alias, and
  `bin/oauth-client.js purge-grants`. Not recorded this way: personal accesses (the sign-in is their
  record), the issuance of OAuth sessions (`oauth.*` events name them), an access that ends by its expiry,
  the removal of a session whose authorization code was never exchanged, one-off upgrade tools.
  **Audit filters that list methods one by one do not include the three actions until you add them;
  `accesses.all` does.** A session removed because its issuance failed now leaves `oauth.token.revoked`
  (reason `issuance failed`). The breach-scope report lists these records without counting them as calls of
  the access.
- The audit rows of successful `accesses.update` and `accesses.delete` calls name the access
  (`content.record.accessId`), and the accesses deleted with it (`related`). The id was only in the path,
  which is not recorded (a refused call still does not name it).
- `audit.storage.filter` / `audit.syslog.filter`: an entry that matches no method is reported at boot and by
  `bin/check-config.js` (it selected nothing, silently).
- Batch calls: the record of a call no longer carries the integrity reference (`content.record`) of an
  earlier create of the same batch.
- **PostgreSQL audit storage: no record is left for an erased account.** With `audit.onUserDelete: erase`
  (the default) and `storages.audit.engine: postgresql`, a call still running while its account was erased
  could leave one audit record under the erased id. The record is now refused, and the erasure removes
  audit records a second time once the account is gone (step `deleteAuditDataStorageAgain`, also
  named in `stepsCompleted` of the erasure ledger). During a rolling restart a worker of an earlier
  version still writes without the refusal. On both
  engines a record refused for this reason is logged at `warn` and is not counted as lost. `keep` is
  unchanged. With the audit on PostgreSQL and the base storage on SQLite, the second removal applies and a
  record is refused from the moment the erasure has marked the account: one written in the last moment
  before that can stay (the server warns about this pairing at boot).
  Cost: each audit record written to PostgreSQL now checks, in the same statement, that its account is
  still indexed, and holds that entry until the record is committed. Measured: about 0.1 ms per record
  under five concurrent writers, nothing measurable with one. With `keep` the check is off.
  **Upgrade note**: records left by earlier versions stay. On a core that never ran with
  `audit.onUserDelete: keep`, and whose base and audit storage are both PostgreSQL, remove them once with
  `DELETE FROM audit_events a WHERE NOT EXISTS (SELECT 1 FROM users_index u WHERE u.user_id = a.user_id);`
  (with `keep`, these rows are the trails kept on purpose).
- **Telemetry is sent when a core stops.** On a normal stop each API worker sends what it has
  aggregated, within 2 seconds, so a restart no longer loses up to one reporting interval. Still lost: a
  worker that is killed or crashes, and an endpoint that does not answer in that time. The same holds for
  SIGINT (Ctrl+C on a core in the foreground). A telemetry send is abandoned after 10 seconds (it had no
  limit).
- A third-party sign-in that fails after its account was found (its session or its hand-off could not be
  made) is recorded in that account's audit log as `sso.failed` (provider and a coarse code, no error). It
  was `sso.refused`, without the account, in syslog only.

### Lost audit records are counted (new admin route, new telemetry metric)

An audit record that cannot be written leaves the call's answer unchanged and an `error` log line, as
before. It is now also counted, so a loss can be alerted on without reading logs.

- **`GET /system/audit-status`** (admin key in `Authorization`; 404 without it, not audited) answers
  `{ audit: { active, scope, since, lost: { total, byKind, byReason, lastAt } } }`: what the answering
  core could not write since it started. Kinds: `valid`, `error` (the record of an API call that
  succeeded or failed), `event` (any other record). Reasons: `storage-write-failed`,
  `storage-unavailable`, `invalid-record`, `syslog-failed`. `scope` is `core` (all the workers) or
  `process` (the answering process only, without a master or when it does not answer). Counts only: no
  account, method or message. Alert on `lost.total` above zero, on every core.
- **Telemetry**, when enabled, sends the counter `audit.records.lost` with the labels
  `audit.record.kind` and `audit.loss.reason` (the values above) and nothing else. This is an addition
  to what a core with telemetry sends.
- A failure to hand a record to syslog no longer prevents it from being stored in the audit storage; it is
  logged at `error` level and counted as `syslog-failed`.
- A core with no audit storage logs it at `error` level, once per worker, and counts each record it cannot
  store (it was silent).
- Not counted: a process stopped between answering a call and writing its record, a storage write that never
  ends, syslog delivery errors reported after the call, and what a command-line tool could not write. A
  restart sets the counts back to zero.

### Batch calls: an audit-log write failure no longer changes a call's answer

- In a batch, a call whose audit record could not be written was answered with `unexpected-error`
  although it had succeeded (a created event was stored, and a retry duplicated it), and a failure while
  recording a failed call ended the whole batch with a 500. As for single HTTP calls and socket.io, each
  call now keeps its own result; the audit failure is logged at `error` level
  (`Failed to audit a batched call`). Operators should alert on that line.
- socket.io calls and same-core delegation token issuance now log a failed audit write at `error` level
  too (was `warn`), with its stack.

### Effective configuration of a core, secrets redacted (new admin route)

Requested for compliance work: reading the safeguards a core actually runs with (for a record of
processing activities, an impact assessment, a configuration baseline) needed shell access to the host
and a manual merge of the configuration files.

- **`GET /system/admin/config/effective`** (admin key in `Authorization`; 404 without it) answers the
  configuration the answering core runs with: `{ configMeta, keys }`. `keys` is a flat map, sorted, keyed
  by dotted path (`http.port`, `oauth.signingKeys.0.kid`), each entry `{ value, source, scope }`:
  `source` names the layer that set it (`default-file`, `base-file`, `override-file`, `bootstrap-file`,
  `env`, `argv`, `derived`, `service-info`, `shipped-plugin`, `built-in`, `platform-db` for the
  observability values a platform row decides), `scope` is `platform` (expected identical on every core)
  or `core` (differs by design: host, ports, paths, local credentials, local tuning).
- **Secrets are never shown.** A secret, or a whole subtree that can carry credentials (SMS provider
  endpoints, telemetry headers, data-store settings, OAuth extension options), is
  `{ redacted: true, class, set, type, placeholder?, size?, fingerprint? }`, with no fragment of the
  value (`placeholder: true` tells that the value is a template one such as `REPLACE ME`).
  `fingerprint` (12 hex) is an HMAC keyed by `auth.filesReadTokenSecret` and bound to the path: equal
  values on two cores show the same fingerprint, and candidate values cannot be tested against it
  without `auth.filesReadTokenSecret`. Every entry that hides all or part of its value carries one (a
  sanitised URL too), so a change in what is hidden still changes the digests; `auth.adminAccessKey`
  (known to whoever reads the document) and `auth.filesReadTokenSecret` never do. None at all when
  `auth.filesReadTokenSecret` is a placeholder, a value published in this repository or shorter than
  16 characters (`configMeta.secretFingerprints: false`).
- **Shown only when classified.** Every key is classified (shown, URL origin only, secret, or opaque); a
  key no rule names (an operator's custom key, a typo, an unknown member of the OAuth, syslog or data-store
  settings) is redacted as `unclassified`, as is a shown key whose name looks like a secret. Every shown
  string is also scanned: one containing a configured secret (or its base64 or URL-encoded form), a PEM
  block, a `Bearer`/`Basic` value, a JWT, key-like material or a `user:password@host` shape is redacted
  (`value-pattern`). A URL loses its credentials, query values and `;` parameters (`sanitized: true`);
  one that does not parse cleanly is redacted rather than shown. Environment variables and command-line
  flags appear only when they set a known configuration key; unknown top-level keys of the
  configuration files are listed by name in `configMeta.unknownTopLevelKeys`.
- **Two digests** in `configMeta.digests` (SHA-256 of the canonical JSON of `{ format, keys }`, object
  keys sorted in UTF-16 code unit order, entries without `source` and `scope`): `platform` over the
  `platform` keys, to compare cores
  (`?digest=true` answers `configMeta` only), and `full` over every key, to compare a core with an
  earlier baseline. `configMeta` also carries `format` (`pryv-effective-config/1`), `coreId`,
  `apiVersion`, `snapshotAt` and the configuration file names.
- Only `digest` (`true` or `false`) is accepted as a parameter (400 otherwise); no parameter widens the
  answer. `Cache-Control: no-store`. Each call is audited without a user (written to syslog when the
  audit syslog is on) and logged (`[config-effective-read]`). The answer is the view of the API worker
  that answers; values the master process alone sets are not in it. Platform storage unreachable: 503.

### Mandrill: merge-tag language (`services.email.mergeLanguage`)

- **New optional key `services.email.mergeLanguage`** (`handlebars` or `mailchimp`, default unset), sent to
  Mandrill as `merge_language`. With `handlebars` and `{{VAR}}` templates, Mandrill HTML-escapes the variables
  (names, links, an administrator's reason). Unset, Mandrill keeps using the account default (Mailchimp
  `*|VAR|*` tags, whose escaping it does not document), as before, and a core with `method: mandrill` now logs a
  boot warning (also reported by `bin/check-config.js`). Any other value refuses the boot. **Operators on
  Mandrill:** convert the templates to `{{VAR}}` and set `handlebars`, or set `mailchimp` to keep them as they are.

### Production refuses the published development admin key and files-read secret

- **BREAKING: a production core (`NODE_ENV=production`, the Docker image) refuses to boot** when
  `auth.adminAccessKey` is `dev-only-admin-access-key`, or `auth.filesReadTokenSecret` is
  `dev-only-files-read-token-secret` or `libjs-test-files-secret`: values shipped in this repository's
  development and test configurations, as good as public. Until now only the published
  `platform.piiHmacKey` was refused. `bin/check-config.js` reports them as a warning ("a production core
  refuses to boot with it"). Set long random values of your own (`openssl rand -hex 32`); a new
  `auth.filesReadTokenSecret` invalidates the attachment read tokens already handed out.

### Account auto-deletion: an administrator can stop a pending deletion for a holder

For the support case of a holder who cannot sign in in time (in hospital, travelling) and whose
account is about to be deleted.

- **New admin route** `POST /system/admin/auto-deletion/clear` (admin key in `Authorization`, method
  `system.autoDeletion.reset`), body `{ "username": "...", "reason": "...", "removeSetting": false }`:
  - by default the **schedule restarts**: its clock starts again from now, as a sign-in would, with
    its full period, reminders and minimum notice; the policy that applies (the operator's preset or
    the holder's own period) is not changed. A holder's own **date** has no clock: refused with
    `400 invalid-operation`, `error.data.reason: "date-schedule"`.
  - `"removeSetting": true` **removes the holder's own schedule** (date or period; the platform's
    policy applies again, from now). It is the holder's own erasure request: use it only on their
    verified request. "Never" is never removed (it would arm the preset).
  - An erasure already started is refused (`400 invalid-operation`, `error.data.reason:
    "erasure-in-progress"`). The same answer when an erasure starts while the call runs: the
    schedule written by the call then stands (nothing is erased by it), without mail or trail row.
  - Answer: `{ cleared, removedSetting, was, autoDeletion, notified }`, where `was`
    and `autoDeletion` give `source`, `mode`, `action`, `deleteAt` before and after, and `notified` is
    `mail` (the holder was mailed), `audit-only` (not mailed: no address, mail off or failed; a row in
    the account's own audit trail) or `none` (neither: nothing was pending and nothing was written,
    `cleared: false`, a repeated call is harmless; or, with `cleared: true`, audit off as well). The
    account on another core: `307` to that core's same route, with `{ server }`.
  - Every change is mailed to the holder with the `reason` as written: plain text, factual, no markup
    and no third party's data. It is recorded in the account's own audit trail (action
    `account.autoDeletion.resetByAdmin`: what was pending, what is now, the reason) and logged (no
    reason, no address).
- **Mail template `account-deletion-scheduled`**: two new variables, `BY_OPERATOR` (`"true"` when an
  administrator made the change) and `OPERATOR_REASON`. The bundled en / fr templates then name the
  support and its reason, and end with "If you did not ask for this, contact the support of your
  platform" instead of the advice to change the password. **Upgrade note:** platforms whose templates
  were seeded earlier keep their stored template until it is set again (`PUT
  /system/admin/mail/templates/account-deletion-scheduled/<lang>/html`). Until then the mail sent
  after an administrator's reset states the new schedule but not the reason, and still ends with "If
  you did not make this change, sign in, change your password right away...", which is the wrong
  advice after a support action: set the template again before using the route. On the Mandrill
  path, the escaping of `OPERATOR_REASON` depends on the platform's own Mandrill template.
- **Fix: the auto-deletion sweep no longer acts on a schedule changed while it checks the account.**
  It never writes its schedule row over one changed since it read it, and it reads the holder's
  setting and the schedule row again right before an erasure, and a last time once the erasure is
  recorded as in progress. A change made meanwhile (the holder moving their date later, an
  administrator's reset) stops that account's pass; the next pass judges it on what is there then. Before, such a
  change landing during the pass could be ignored, or written over, and the account erased.

### Access requests: `returnURL` checked at creation, return origins per app (`access.returnOrigins`)

`POST /reg/access` stored the `returnURL` as sent, and auth pages navigate to it once the user
decides. It is now checked when the request is created (it cannot be changed afterwards):

- **BREAKING: the shape is always checked.** A `returnURL` is absent (`undefined`, `null`, `false`,
  `""` or `"false"`, the poll-only mode), or a string that parses as an absolute URL with no control
  character, no `user:password@` part and a scheme other than `javascript:`, `data:`, `vbscript:` or
  `blob:` (an `http(s)` address must carry its `//`). Anything else is refused with
  `400 invalid-parameters` and `error.data.param: "returnURL"`. An `http(s)` address, a custom scheme
  (`myapp://callback`) or a `file:` page URL (hybrid apps) is accepted as before.
- **New optional key `access.returnOrigins`** binds app ids to the origins their requests may return
  to, with the grammar of `auth.trustedApps`: `<appId>@<origin>` entries, comma separated, a leading
  `*.` label for subdomains, `:*` for any port, `*` as the app id to bind every app, `<appId>@*` to
  exempt one. A bound app's request whose `returnURL` is on no registered origin (scheme, host and
  port compared; the path is free) is refused with the same `400`; the message neither echoes the
  value nor lists the origins. An unbound app, and any app when the key is unset (the default), is
  not restricted. A malformed entry refuses the boot (and `bin/check-config.js` reports it). Set it
  identically on every core.
- This is redirect hygiene, not client authentication: whoever creates a request can still read its
  outcome by polling. Apps that need their redirect bound to the client use the OAuth2 flow.

### Erasure ledger: unfinished-registration trigger

- The erasure ledger records (2.0.0-rc.89) take one more `trigger` value: `unfinished-registration`.
- Wording: the record a core keeps while an erasure runs is "the record of the erasure in progress";
  "erasure ledger" now names this durable record only.

### Registration email codes have 10 symbols

- **The code `POST /reg/email-challenge` mails has 10 symbols (about 50 bits), shown `XXXXX-XXXXX`**, from the same
  alphabet (no 0, O, 1 or I); it had 8. The attempt budgets are unchanged. A code mailed before the upgrade still
  verifies; the separator and the case still do not matter.
- **Release order:** an auth page that caps the code field at 8 symbols cannot submit the new codes. Deploy
  app-web-user-account from its release that takes 10 symbols before, or with, this core; a custom registration
  page must accept 10 symbols too.

### Erased accounts: no database re-created in a kept directory, no row stored on PostgreSQL

Work still running for an account while it is erased (a long request, a CMC dispatch reading a peer)
can no longer store rows in the tables listed below, nor re-create files in a kept directory.

- **SQLite with `audit.onUserDelete: keep`**: the erasure leaves the account's directory with its
  audit files and a marker file, `erased.json` (`{"v":1,"erasedAt":<ms>}`; no username), and nothing
  else. While the marker is there no new file is created in that directory: late work for the erased
  account no longer re-opens empty databases there (`account-*`, `baseStorage-*`, events, series, an
  attachments folder) and is refused as for an erased account's removed directory. The marker is on
  disk: every process of the core reads it, and it survives restarts. Restoring the account
  (`bin/backup.js --restore`, whole core or `--user`, with or without `--overwrite`) removes it first.
  Directories kept by erasures before this release carry no marker: empty databases found next to
  their audit files hold no row and may be removed.
- **PostgreSQL**: the database refuses a new row for a user id that the users index does not hold
  (SQLSTATE `PU001`), in `events`, `streams`, `accesses`, `profile`, `webhooks`, `account_fields`,
  `passwords` and `store_key_values`. The erasure removes an account's index entry before its data,
  and an insert in flight holds that entry until it commits: once the entry is gone, no new row is
  stored for the account in those tables. Installed at boot (function `refuse_unindexed_user()`, one
  `BEFORE INSERT` trigger per table, a trigger found disabled is enabled again with a warning) and by
  the migration `20261121_120000_unindexed_user_guard`. Rows already stored are not checked. Not
  checked: `audit_events` (kept for erased accounts under `keep`), `series_data` (series points) and
  `attachment_files` (attachment content stored in PostgreSQL). `event_streams` (an event's stream
  links) has no trigger, but a link is now written only while its event row exists, and an account
  deletion removes the events before the links, so no link is left for an erased account either.
- A request whose account is erased while it runs, and whose write or file open is refused as above,
  answers `404` `unknown-resource` ("Unknown user"), as a request naming an unknown account (it was a
  `500` unexpected error). The server logs each such refusal at warn, with the table: outside an
  erasure it points at a write under a wrong user id.
- **Upgrade and rollback.** All processes of a core must run this release: a process of an earlier
  release writes a registration's personal access before the account's index entry, which the
  database now refuses (registration with a session fails). During the upgrade, do not let a process
  of the earlier release serve registrations once a process of this release has started on the
  database. To roll back to an earlier release, first remove the guard (the earlier release does not
  remove it), with every process stopped:

  ```sql
  DROP TRIGGER IF EXISTS refuse_unindexed_user ON events;
  DROP TRIGGER IF EXISTS refuse_unindexed_user ON streams;
  DROP TRIGGER IF EXISTS refuse_unindexed_user ON accesses;
  DROP TRIGGER IF EXISTS refuse_unindexed_user ON profile;
  DROP TRIGGER IF EXISTS refuse_unindexed_user ON webhooks;
  DROP TRIGGER IF EXISTS refuse_unindexed_user ON account_fields;
  DROP TRIGGER IF EXISTS refuse_unindexed_user ON passwords;
  DROP TRIGGER IF EXISTS refuse_unindexed_user ON store_key_values;
  DROP FUNCTION IF EXISTS refuse_unindexed_user();
  ```

  Starting this release again installs it again.
- **Loading data with your own PostgreSQL tools**: a data-only `pg_restore` into an existing schema
  loads tables in an order that puts rows before their `users_index` entries; run it with
  `--disable-triggers`, or `SET pryv.unindexed_writes = 'allow'` in that session. A full `pg_restore`
  (schema and data) creates the triggers after the data and is not affected; `bin/backup.js` writes an
  account's index entry before its data and is not affected either.
- Registration with a session writes the account's index entry before its personal access; nothing
  changes for clients.
- Cost: one index lookup and row lock per inserted row of those tables. Measured on a single writer:
  11 to 18 µs per single-row insert, 0.3 to 1.7 % of the time of an `events.create` in an API batch
  call; a throughput comparison with and without the guard was within its measurement noise. Not yet
  measured: several concurrent writers of one account, which all lock the same index entry (bench
  script `components/api-server/test/bench/pg-unindexed-writes.bench.js`).

### Generated tokens drawn from the system's secure random source

- **Access tokens, personal (session) tokens and password-reset tokens that the server generates**
  are now drawn from `node:crypto` directly, instead of an id library that would silently fall back
  to a non-cryptographic source where the platform lacks one. Same shape as before (24 lowercase
  letters and digits, a letter first); existing tokens are unchanged.

### Inter-core certificates: purpose and CA limits

- **Node certificates issued when a core joins a multi-core platform** now state their purpose (an
  end entity, not a CA; digital signature; TLS server and client authentication) instead of leaving
  it to each verifier's defaults, and a newly created cluster CA may sign end-entity certificates
  only (`pathlen:0`). The core id, hostname and address given for a node certificate are checked to
  be plain names and an IP address. Certificates already issued and existing CAs are unchanged;
  nothing to do on upgrade.

### Webhook calls are signed

A receiver can now check that a webhook call comes from the platform, without a secret in the
webhook URL.

- `webhooks.create` returns a `secret` (`whsec_` followed by 43 characters) in its result, once:
  no other method returns it, so store it when the webhook is created.
- Each call of a webhook with a secret carries a `Pryv-Signature: t=<unix seconds>,v1=<hex>` header.
  `v1` is the HMAC-SHA256, keyed with the secret (the whole string, as UTF-8), of `t`, a `.` and the
  exact bytes of the request body. Verify it on the raw body, before parsing the JSON, with a
  constant-time comparison, and refuse a call whose `t` is more than 300 seconds away from your
  clock. Every call is signed afresh (retries and `webhooks.test` included); split the header on
  `,` and ignore keys you do not know.
- New method `webhooks.rotateSecret` (`POST /{username}/webhooks/{id}/rotate-secret`): replaces the
  secret at once and returns the new one in `webhook.secret`. Same access rules as
  `webhooks.update`; refused (`forbidden`) to an account delegate for a webhook whose URL it may not
  read in full.
- The account owner (a personal access) may rotate the secret of an app's webhook: the app then no
  longer knows the secret, and calls `webhooks.rotateSecret` itself to learn a new one.
- A call already under way when the secret is rotated may still carry the previous signature.
- Webhooks have a read-only `signed` property (`true` when calls carry the signature).
- Webhooks created before this release have no secret and send unsigned calls (`signed: false`)
  until `webhooks.rotateSecret` gives them one. Not a breaking change: a receiver that ignores the
  header works as before.

### Access requests: opened only by the auth page (`access.openedOnlyByAuthPage`, off by default)

A pending access request (`POST /reg/access`) lives `access.unopenedRequestTtl` seconds (default
600) until it is first read, then the full hour. By default any read opens it, the app's own polls
included, so an app that polls right away keeps every request alive for the hour even when nobody
looks at the auth page.

- New setting `access.openedOnlyByAuthPage` (default `false`: unchanged behaviour). When `true`,
  only a read carrying `?authPage=1` (`GET /reg/access/{key}?authPage=1`) opens the request; the
  app's polls still read it but no longer stretch its unopened life.
- The app-web-user-account auth page sends `?authPage=1` from its next release. Turn the setting on
  only once your auth page sends it: otherwise requests stay at their unopened life while the user
  is still deciding.
- A courtesy flag, not a control: anyone can add `?authPage=1` to a read; it only restores the
  current behaviour for that request, and the per-IP request budget is unchanged.

### Per-account and per-connection limits (on by default)

New ceilings protect a core from one token or one account taking all of a worker's capacity. Each
is set in the configuration, applies per API worker process, and `0` turns it off. The defaults sit
far above normal use: a client that reaches one gets a clear error to retry later.

- **Calls in progress per account and per access: `limits.requests.maxInflightPerUser` (default 64)
  and `limits.requests.maxInflightPerAccess` (default 32).** Authenticated HTTP, batch (counted
  once) and socket.io calls running at the same time on a worker; one access gets half its
  account's budget, so one shared token cannot keep the owner out. Calls without an access
  (`auth.login`, password reset, …) are not counted. Past either a call answers **429
  `too-many-requests`** with `Retry-After: 1` without running. A streamed read counts until it has
  been sent (a result never read is let go after 10 minutes, with a warning in the log). A client
  firing more calls at once than these budgets gets 429 for the extra ones and should retry them.
- **Shape of the parameters: `limits.json.maxDepth` (default 64) and `limits.json.maxObjectKeys`
  (default 10000).** The nesting depth of a call's parameters and the key count of any one object
  in them. The parameters object itself is level 1, so the depth left for event `content` or
  `clientData` is a little lower and depends on the call (63 in `events.create`, 62 in
  `events.update`, 61 inside a batch). Past either the call answers **400 `invalid-parameters-format`**. Deeply nested content
  used to reach recursive code (cloning, comparison, the database's JSON input) and could fail
  there with an unexpected error.
- **socket.io connections: `socketIO.maxConnectionsPerAccess` (default 20) and
  `socketIO.maxConnectionsPerUser` (default 100).** Past either a new connection is refused at the
  handshake: the client's `connect_error` carries `data: { id: 'too-many-requests', message }`.
  A slot is freed when its socket disconnects.
- **socket.io calls in progress per connection: `socketIO.maxInflightCallsPerConnection` (default
  16).** A call (subscription messages included) arriving past it is answered with a
  `too-many-requests` error without running: a client that sends many calls at once on one socket
  without waiting for their answers must queue them or retry the refused ones.
- **socket.io scoped subscriptions: `socketIO.maxScopesPerConnection` (default 100).** A `subscribe`
  that would hold more scopes on the connection is refused with `invalid-operation` and adds none of
  its scopes; a scope key longer than 256 characters is refused with `invalid-parameters-format`.
  A `subscribe` is now all or nothing: when one of its scopes fails, none of them is kept (a scope
  prepared before the failing one used to stay held without delivering notifications).
- Access changes now re-check an account's open socket.io connections at most once per second (a
  burst of changes costs one more pass at the end of that second, not one per change).

### Multi-core: cached routing lookups and a DNS response rate limit (on by default)

Which core hosts a username used to be read from the platform database, at its most expensive
consistency level, for every `/{username}/*` request and every embedded-DNS query: a stream of
requests or forged UDP queries for random names became a stream of cluster-wide reads.

- **Routing cache: `cluster.userCoreCache.positiveTtlMs` (default 30000) and `negativeTtlMs`
  (default 5000).** Each process keeps the answer for the wrong-core check (421 `wrong-core`) and
  the DNS answer for `<username>.<domain>`: a found mapping for 30 s, an unknown name for 5 s.
  Consequences: an account moved to another core can still be routed to its former core for up to
  30 s, and a name just registered can be unknown for up to 5 s, on another core and on another
  process of the same core (the embedded DNS runs in the master process, registrations in the API
  workers). Uniqueness checks (registration, renames) never use the cache. `0` turns either off.
- The cached routing read is `linearizable` instead of `strong` on rqlite: just as up to date,
  without a Raft log entry per read (other reads of the name-to-core mapping stay `strong`). It
  fails, as before, while the cluster has no leader (rqlite's linearizable wait is 1 s by
  default). An external rqlited (`storages.engines.rqlite.external`) must support the
  `linearizable` read level; the bundled version is 10.7.5. A read at `strong` or `linearizable`
  that rqlite answers with no result (no leader yet) is now an error instead of "no such row".
- **DNS response rate limit: `dns.responseRateLimit.perSecond` (default 20) and `slip` (default
  2).** Answers that need a platform lookup (a `<core>.<domain>` or `<username>.<domain>` name,
  found or not) are limited to 20 UDP answers a second per client network (/24 IPv4, /56 IPv6),
  counted together whatever the name (not per identical answer, as BIND's response rate limiting
  does). Past it the answers are dropped, except every second one, sent truncated (TC=1) so a real
  resolver retries over TCP; a refused query costs no lookup and is logged as "UDP lookup
  answer(s) refused by dns.responseRateLimit". Other names (apex, static, service, hosted sites)
  and TCP are not limited by it.
- **Unknown names per client: `limits.routing.unknownNamesPerClientPerMinute` (default 60).** A
  name not in the routing cache still costs one platform read. A client (IPv4 address or IPv6
  /64, as seen through `http.trustedProxies`) whose `/{username}/*` lookups found no account more
  than 60 times in a minute gets **429 `too-many-requests`** for names not already cached until the
  minute ends; names it already looked up (existing accounts or not) keep their answer, and other
  clients are not affected. Counted per API worker. `0` turns it off.
- **DNS lookups of unknown names, server-wide: `dns.responseRateLimit.missesPerSecond` (default
  100).** Forged queries for random names spread over many networks pass the per-network limit.
  The embedded DNS now bounds, for the whole server, the UDP lookups of names it does not already
  know (not a core, not an account in the routing cache) that found nothing, lookups still running
  included. Past it, such queries are refused the same way (dropped, every `slip`-th sent
  truncated) until the next second and logged as "UDP lookup(s) of unknown names refused by
  dns.responseRateLimit.missesPerSecond"; known names and TCP are still answered. During such a
  flood, an existing account the DNS has not resolved in the last `positiveTtlMs` (30 s) counts as
  unknown too: its resolver gets the truncated answer and retries over TCP. A lookup that does not
  end stops counting after 5 s. `0` turns it off.
- **The embedded DNS answers core information from its refreshed list.** Core names
  (`<core>.<domain>`), the core of an account, `lsc` and the service names (`reg`, `access`,
  `mfa`) and hosted sites are answered from the core list the DNS already re-reads every 30 s,
  instead of one or two platform reads per query, so a flood of an existing account's name costs
  no core read. A core registered, changed or taken out is seen by the DNS at the next refresh
  (within 30 s); an account on a core not in the list yet is answered by reading that core. If
  the refresh keeps failing for 90 s, every answer reads the platform again, as before.

### Open sockets no longer keep a personal session alive on their own (behaviour change)

- **The periodic re-validation of open socket.io connections** (every
  `oauth.clientRevokeCheckSeconds`) re-checks the access and its session but no longer extends the
  session: a socket left open with no calls lets its personal session expire after
  `auth.sessionMaxAge` (14 days by default) like an idle browser tab, and is then disconnected at
  the next re-validation. Calls on the socket keep the session
  alive, as HTTP requests do, with at most one session write per connection a minute. A client
  that only listens for notifications over a personal token must make a call from time to time
  (or reconnect after a new login). A session that has expired is no longer extended by any
  request, HTTP or socket: it stays expired.
- **`oauth.clientRevokeCheckSeconds` and `caching.accessMaxAgeSeconds` above 300 are used as
  300.** They bound how long a revoked or narrowed access keeps working where no invalidation
  arrives; the boot warning above 300 s now says that 300 s is used instead.

### Webhooks per access, per account and scopes per webhook (on by default)

- **`webhooks.maxPerAccess` (default 10), `webhooks.maxPerUser` (default 100) and
  `webhooks.maxScopes` (default 20).** Each webhook is an outbound call per change of the account
  (at most once per `minIntervalMs`) and each scope is prepared with its stream subtree. Past a count
  `webhooks.create` answers **400 `invalid-operation`** naming the limit; more scopes than allowed
  on `webhooks.create` or `webhooks.update` answers **400 `invalid-parameters-format`**. Webhooks
  already stored keep working. `0` turns each off.

### Stream tree, stalled readers and mail budgets (on by default)

More ceilings of the same kind, each configurable, `0` turning it off. A cap refuses the write or
call that would pass it; what an account already holds stays readable.

- **Stream tree: `limits.streams.maxDepth` (default 32) and `limits.streams.maxPerAccount`
  (default 10000).** A stream may sit at most 32 levels deep (a root stream is level 1), on
  creation and on a move (`streams.update` with `parentId`: the moved stream's whole subtree
  counts). An account holds at most 10000 streams in its own store, trashed ones and its built-in
  account streams included. Past either `streams.create` / `streams.update` (and `accesses.create`
  / `accesses.update` creating a stream from a permission's `defaultName`) answer **400
  `invalid-operation`**, naming the limit. Every call of an account works on its whole tree, and a
  chain a few hundred levels deep made stream creation fail with an unexpected error. Streams of
  other data stores are not counted. Soft limits: creates running at once can pass a cap by a few
  streams.
- **Stream ids per event: `limits.events.maxStreamIds` (default 100).** Distinct `streamIds` of one
  event (duplicates count once); past it `events.create` / `events.update` answer **400
  `invalid-parameters-format`**.
- **Idle connections: `http.responseIdleTimeoutMs` (default 120000).** A connection with no traffic
  either way for 120 s is closed. A client that stopped reading a response used to hold its
  database cursor (and the call's slots) for as long as it kept the connection open. socket.io
  websocket connections are not affected; a client receiving a long response keeps it open by
  reading it. The timer runs on traffic, so a call whose server-side work is silent for longer
  (no response byte yet) is cut as well while the work carries on: keep the value above your
  slowest call (and above the worker ingress's 60 s upstream timer, which answers 504 first).
- **Streamed audit reads per access: `limits.audit.maxConcurrentReadsPerAccess` (default 1).** One
  access reads its audit (`events.get` on `:_audit:` streams) once at a time on a worker; a second
  read while the first is still being sent waits for it (a client sending several at once gets them
  one after the other), up to `limits.audit.maxReadWaitMs` (default 30000), then answers **429
  `too-many-requests`**. Each such read holds a connection of the small audit read pool until it
  has been read.
- **Mail a caller can trigger:**
  - registration codes (`auth.emailChallenge`) per client address:
    `account.emailVerification.registrationCodesPerIpPerHour` (default 10). Past it the request
    answers **429 `too-many-attempts`** with `data.reason: 'ip-limit'`. The per-address budgets
    stay as they were.
  - verification mails per account to distinct addresses:
    `account.emailVerification.addressesPerAccountPerDay` (default 10; an address already mailed
    that day is free). Past it an address added with `account.update` (`emails.add`) gets no mail
    (the address is still added, as when the resend cooldown applies), and an `emails.resend`
    answers **429 `too-many-attempts`** with `data.reason: 'account-address-limit'`.
  - a breaker on this core's caller-triggered mails: `services.email.maxPerHour` (default 500),
    counted separately for registration mails (codes and welcome) and account mails (verification
    and password reset), so a flood of registration codes cannot stop password resets. Past it the
    mails of that class are refused for the rest of the hour (**429 `too-many-requests`** where the
    request waits for the mail; the welcome mail is skipped) and each API worker logs one warning.
    Notices the platform sends on its own (deletion reminders, MFA changes, ...) are not
    counted nor stopped. Size it above your busiest legitimate hour: each gated registration costs
    two registration mails.
  - behind a shared address (clinic or campus NAT), or with `http.trustedProxies` not set behind a
    proxy (every client then shares the proxy's address), the per-address code budget is shared:
    raise `registrationCodesPerIpPerHour` accordingly.

### A token chosen for a new access must be at least 16 characters

- **`accesses.create` with an explicit `token` now refuses one shorter than 16 characters**, measured
  after slugification (what is stored), with `400 invalid-parameters-format`. A token is a bearer
  credential: a short one can be guessed. Omit `token` to get a generated one (25 characters).
- **`POST /reg/access` refuses such a `token` up front** (`400 invalid-parameters`): the auth page
  applies the token an app asks for through `accesses.create`, so a short one would otherwise fail
  only after the user signed in and consented.
- **Behaviour change** for an integration that chooses short tokens. Existing accesses keep their
  tokens, whatever their length; only new ones are checked. A reserved name (`null`, `__proto__`, ...)
  is still refused with `invalid-item-id`.

### Store keys built from client addresses and emails are keyed hashes

- **Every store key built from a client address or an email** was a plain sha256 of it, which a
  listing of the store reverses by enumerating addresses or running a mailing list through it. In
  the platform database: the failed-password and password-reset budgets per address, the
  `/reg/access` creation budget, the registration email challenges and the verification-mail send
  slots. In the core's cluster store: the per-address budgets of the email lookup, external-id
  probe, invitation check and email challenge routes, and the per-account mail budgets. They are now
  an HMAC-SHA256 under a key derived from `auth.adminAccessKey` (identical on every core already),
  so nothing is to configure. A process that cannot read that setting falls back to the plain hash
  and logs a warning once.
- **Upgrade note:** what is in flight when a core is upgraded is not found under the new keys: the
  budgets start again (at most one window of extra attempts), a pending registration code must be
  requested again, and a registration whose address was already verified but not yet used must
  verify it again. During a multi-core rolling upgrade, cores on different versions count the same
  address separately, and a code requested on a core not yet upgraded is not found by an upgraded
  one until it is requested again.

### Operator sweep for CMC retry rows left by erasures

- **`node bin/reconcile-user-cores.js --cmc-retries` lists the CMC retry rows (`cmc-internal/retry-cmc`
  events) left under ids the users index does not hold**, the leftovers that earlier releases could
  write after an account's erasure (each holds a counterparty's invite URL with its token), and
  replaces the query given in 2.0.0-rc.72. It reports by default; `--apply` deletes the rows of an
  id that holds nothing else (no account field, password, other event, stream, access, profile or
  webhook) and has no erasure record, re-checking the index, the erasure record and the account
  store in the delete itself.
  PostgreSQL only (on SQLite those rows stay in the erased account's directory). Never run as part
  of an upgrade: an empty users index facing such rows is refused (exit 3) unless
  `--force-empty-local`.

### socket.io: calls running at the same time on one connection are audited under their own method (fix)

- Every call on a socket.io connection used to share one context, so two calls running at once
  could swap their method id: the audit row (and the access usage count) of one call could name the
  other call's method. Each call now runs with its own context over the connection's.

### Keys stored encrypted at rest: the new envelope is written

- **Upgrade note, multi-core: every core of a platform must run 2.0.0-rc.86 or later before this
  release is deployed on any of them.** Keys stored encrypted at rest (TLS and ACME account keys,
  authenticator secrets, observability credentials, transfer identities) are now WRITTEN in the
  envelope that 2.0.0-rc.86 started reading: bound to the row that holds it, tag length pinned, the
  TLS and ACME keys under a key derived for that purpose from `letsEncrypt.atRestKey` (the
  configured value is unchanged). A core before 2.0.0-rc.86 cannot read these rows, and going back
  to such a release after this one has run is not possible without restoring them; going back to
  2.0.0-rc.86 to 2.0.0-rc.89 stays possible (they read the new envelope). Rows already
  stored stay readable and are rewritten in the new envelope when written again (the ACME account
  key once, at the next account check).

### An access reading itself gets its `clientData` without the credentials of the URLs in it (fix)

- **`GET /access-info`, and `GET /accesses/{id}` by a non-personal access on its own id, now return
  `clientData` with the user part (the token) of every URL in it removed** (scheme, host, path and
  query kept), the same removal `accesses.get` applies where it withholds an access's credentials.
  An access's `clientData` can hold endpoints written there by another account (a CMC
  counterparty's back-channel, for one), whose tokens are not the holder's to read. The access's own
  `token` and `apiEndpoint` are still returned.
- **Behaviour change:** an app that stored a URL with credentials in its own access's `clientData`
  and read it back through these calls now gets it without them; keep credentials out of
  `clientData`.

### CMC: an accept only updates a relationship made with the same account (fix)

- **An incoming accept that resolves to a relationship this account already holds (same
  counterparty, same scope) now updates it only when it comes from the account the relationship
  was made with:** its `grantedAccess.apiEndpoint` must be the one recorded on the relationship
  (scheme, host and path; the token may differ). A relationship recorded without an endpoint is
  only updated through the capability it was made with. Otherwise the accept fails with
  `cmc-incoming-accept-counterparty-endpoint-mismatch` (not retried) and the existing relationship
  is left as it was. The counterparty username of an accept is compared in lowercase.
- **Behaviour change:** a counterparty whose account moved to another host or path can no longer
  re-accept onto the existing relationship; the relationship is revoked and made again.

### CMC: an accept through a capability link takes the capability from its stream, not its content (fix)

- **An accept written to a capability's responses stream is now tied to that capability whatever
  its content says.** The capability used to be read from `content.capabilityId`, which the
  accepter writes: an accept leaving it out skipped the capability lookup, so a `single-use` link
  stayed `open` (it could be used again), the invite was not stamped `accepted`, and a
  `content.inviteEventId` chosen by the accepter (possibly another invite of the requester) was kept
  on the `:_cmc:inbox` mirror. The capability is now taken from the responses stream the accept was
  written to (the only one its token can write).
- **New failure case:** an accept whose `content.capabilityId` names another capability than its
  responses stream is not processed: the stored accept is marked failed with
  `cmc-incoming-accept-capability-mismatch`, no relationship is created and the link is not
  consumed.
- The inbox mirror only carries an `inviteEventId` the server resolved from the capability; one
  supplied in the accept content is dropped.
- **The relationship scope of such an accept comes from this side's own copy of the offer.** The
  accept's `requesterOriginStreamId` / `requesterAppCode` used to win over it, so an accept could
  have its anchor streams and back-channel permissions placed under another app scope of the
  account. They are now only used when the offer copy carries no scope.

### OAuth2 registry clients: a re-consent for a stream below a held one no longer lowers the grant there (fix)

- **A request asking a stream at a level the grant already gives it through the stream tree (a held
  ancestor, or `*`) no longer narrows the grant there.** Example: a grant holding `P` at
  `contribute`, then a composed re-consent asking `C` (below `P`) at `read`: the grant used to
  become `[P: contribute, C: read]`, so the app lost `contribute` on `C` for the grant and every
  earlier session. The composed screen now shows `C` held, at `contribute` (`currentlyGranted`,
  `currentLevel`, never `optIn`), the grant keeps `contribute` on `C`, and the new session is still
  cut to the request (`C: read`). A consent without `shownDigest` is joined the same way (it never
  narrows, through the tree included).
- A stream under an exclusion mask of the grant, asked wider than what the grant gives it, or not
  created yet, is a new entry as before.
- **New refusal case:** a level the grant gives through the tree and a requested level that no
  level covers (`read` and `create-only`, either way) answer `400 invalid_scope` with
  `reason: "permission-level-conflict"` at `/offer` and `/accept`, as for a stream held by its own
  entry.
- The `shownDigest` of such screens changes: a consent screen loaded before the upgrade and
  accepted after it answers `consent-out-of-date`; restart the flow.

## 2.0.0-rc.89 - 2026-11-26

### Erasure ledger: a durable record of each erased account (on by default)

Requested by an operator: a way to prove, after the account is gone, that an account was erased, and
to keep a restore from bringing an erased account back unnoticed.

- **Every account erasure writes one record** in the platform database (replicated to every core),
  once all the data is gone: keyed hashes (HMAC-SHA256) of the user id and of the username, when the
  erasure started and ended, what decided it (`trigger`: `holder` and `admin` for `DELETE /users/:username`
  with the personal token or the admin key, `date` and `inactivity` for the auto-deletion,
  `ledger-replay`), the core, the steps done, the `audit.onUserDelete` mode, the attempts and the server
  version. No username, email, address, access id or content. Nothing is written for the rollback of an
  account creation that failed, or `DELETE /system/users/:username?onlyReg=true` (they erase no
  account). An unfinished
  erasure recorded by an earlier version without a trigger gets the trigger `unknown` when completed.
  A later erasure of the same id replaces the record: after a restore marked it restored, as a new
  record; otherwise (an account a storage restore brought back, erased again by `bin/erasures.js
  --replay`) keeping the first erasure's date and trigger in `firstDeletedAt` / `firstTrigger`.
- **A record that cannot be written fails the erasure**: the data is gone, the call answers an error,
  and the erasure is completed (this last step only) by the next auto-deletion sweep pass once the
  erasure has been idle 15 minutes (passes run every 6 hours by default), as for any erasure that stops
  half way. An erasure never looks finished without its record.
- **One log line per record** (`account erased`, with `userIdHash`, `trigger`, `coreId`): a log shipper
  keeps a second copy.
- **New admin routes** (admin key in `Authorization`, any core answers):
  - `GET /system/admin/erasures?since=<ms>&limit=<1..1000, default 200>&after=<cursor>`: the records
    erased since a time, oldest first, `{ erasures: [{ userIdHash, deletedAt, trigger, coreId, ... }], next }`;
    pass `next` as `after` for the next page (`null` on the last one). The order is by erasure date,
    and a record can arrive after later ones were listed (merged from a backup, written by a core whose
    clock lags, an erasure completed by a later sweep pass): a forwarder polling with `since` must
    overlap its window (e.g. `since` = its last poll minus a day) and drop the `userIdHash` +
    `deletedAt` pairs it already holds.
  - `POST /system/admin/erasures/lookup` with `{ "userId": "..." }` or `{ "username": "..." }` (any
    case): `{ erased, erasures, keyId, otherKeyRecords }`. A POST, so that the id or name stays out of
    URLs and access logs. A name used again by a later account answers "an account of this name was
    erased at T". The name is the one the account held when erased: its aliases are not matched.
    `otherKeyRecords` counts the records written under another key, which no lookup can match: when it
    is not 0, `erased: false` is not a proof.
- **New configuration** (platform-wide: the same values on every core):
  `accountErasure.ledger.enabled` (default `true`), `accountErasure.ledger.retentionDays` (default
  `1825`, five years; `0` keeps the records forever; the sweep removes older records; a value under 365
  gets a boot warning), and `accountErasure.ledger.hmacKey` (base64 of 32 bytes; empty: derived from
  `auth.adminAccessKey`).
  - **Retention is the shortest one set on any core**: every core's sweep purges the shared ledger with
    its own `retentionDays`, so one core set to 30 days removes the records of all. Set the same value
    everywhere, and keep it at least as long as your longest backup retention: a record purged while a
    backup taken before its erasure still exists lets that backup bring the account back unnoticed.
  - **A key change disarms the ledger for the records written before it**, unless the old key is kept:
    those records stay listed (each carries a `keyId`) but are no longer matched by an id or a name, so
    the lookup does not find them, a restore no longer refuses those accounts and `bin/erasures.js
    --replay` no longer finds them. With the key derived (empty `hmacKey`), rotating `auth.adminAccessKey`
    is such a change: set `hmacKey` first. Every core must use the same key. The restore, the lookup,
    `--check` and `--replay` warn with the count of records under another key. Destroying the key makes
    the records anonymous. Both hashes are pseudonymous personal data while the key exists: the record is
  kept for the proof of erasure (accountability), minimised and time-limited; add one line for it to
  your record of processing activities.
- **Behaviour change of `bin/backup.js --restore`:** an account erased after the backup was taken is
  **not restored**: the ledger records its erasure (and no restore since), or an erasure of it started
  on this core after the backup and stopped unfinished (until now a plain restore withdrew such an
  erasure). A whole restore lists it under "Erased after this backup" and restores the others (exit
  code `3` when it restores nothing else); a `--user` restore of it fails, naming the override.
  **`--restore-erased`** restores it anyway and marks its record `restoredAt` (the record is kept; for
  an erasure that never completed, its record is written, already marked restored), once
  `--verify-integrity`, if given, kept the account: an account rolled back stays recorded as erased.
  When a record cannot be marked, the restore lists it and exits `4` (`--replay` would erase that
  account). A restore that cannot read the ledger (its key cannot be built) is refused, unless
  `--restore-erased`. A chain is dated per account by the newest run that holds it.
- **Platform backups carry the ledger**, and a restore merges it into the live one (a newer erasure
  wins, nothing is removed): a platform database rebuilt from a backup keeps the proof of the erasures
  made before it.
- **New tool `bin/erasures.js`**: `--list [--since <ms | ISO date>] [--limit <n>]`, `--check <userId |
  username>`, and `--replay [--apply]` for a core whose storage was restored from a snapshot or a
  database dump taken before some erasures: it looks up every account of this core in the ledger,
  lists by id those recorded as erased and not restored since (a dry run by default), and with
  `--apply` erases them again, with the trigger `ledger-replay`. Check the list before `--apply`: an
  account restored by a restore that could not mark its record is in it.

## 2.0.0-rc.88 - 2026-11-25

### Consent offers can require a verified email address (#173)

- **`request.requireVerifiedEmail: true` on a `consent/request-cmc` offer** (new, optional): the accept is refused
  while the accepting account's primary email address is not proved. The accept trigger ends `failed` with the new
  reason `cmc-verified-email-required` (no detail, not retried); nothing is granted, the core sends nothing to the
  requester, and the link stays usable, so a new accept works once the address is proved.
- The address is that of the account the accept is written on, also when a delegate accepts for an account it manages.
- The offer must ask `:system:email` at `read`, `mandatory` when `allowUserChoice` is set; a membership offer cannot
  carry the requirement. Refused at write (`cmc-invalid-event-content`) and again at accept
  (`cmc-offer-invalid-permissions`).
- A core that enforces it advertises `features.cmcRequireVerifiedEmail: true` in its service info; an earlier core
  stores the field and ignores it. An earlier offer that carried the field in another shape is refused at accept.
- **Not a guarantee to the requester, even with the flag.** It stops ordinary clients and guides the person. It is
  enforced on the accepter's side, and a person determined to can answer a link with a grant made by hand. A requester
  that acts on the address must read the `verification/email` event through the grant each time it uses the address.
- OAuth: the first authorization on such an offer is checked too, and answers `400 invalid_grant` when the address is
  not proved. Offers without the field are unchanged.

### Security: Node.js 24.22.3

- The Docker image moves from Node 24.22.1 to 24.22.3, which carries the Node.js security release of
  2026-11-10 (seven high-severity fixes, among them disclosure of process memory to an HTTP peer and an
  uncaught exception a remote client can trigger in a TLS server, so a core that terminates TLS itself is
  directly exposed). `engines.node` is now `>=24.22.3 <25.0.0`; the server warns at boot and
  `bin/check-config.js` reports a problem on an older Node. Native installs: upgrade Node to 24.22.3 or
  later and run `npm rebuild`; a host can take the Node upgrade before this release.
- The rebuilt image also takes Debian's fixed glibc (CVE-2026-19499, CVE-2026-5435).

## 2.0.0-rc.87 - 2026-11-18

### OAuth2 registry clients: the session of a composed re-consent holds the request only (behaviour change)

- **A consent posted with `shownDigest` mints a session cut to the request.** The session (and its
  refresh chain) holds the ticked streams the request names, through the stream tree (a ticked
  stream below a requested one counts), each at the lower of the ticked and the requested level;
  the ticked features are kept. Previously the session held everything ticked on the composed
  screen, so an app asking one stream over a grant of 142 got a session (and a refresh chain) on
  all 142, and a token `scope` naming them. The grant itself is unchanged: it still becomes
  exactly what was ticked, so the streams held outside the request stay granted for later
  requests. Sessions minted earlier keep their own chain (no narrowing at refresh). A consent
  without `shownDigest` is unchanged (its session was already the request's subset). A requested
  stream below a held one is in the session only when its own entry is ticked.
- **Scope grammar extensions:** a session is now often narrower than its grant. An `echo` must name
  tokens from the session's `permissions` only (as the extension contract already says), not from
  the grant state alone, or the consent's scope cannot be computed.
- **New refusal:** a composed consent that keeps none of the requested streams answers
  `400 invalid_scope` with `reason: "request-no-reach"`, before anything is written (it used to
  mint a session holding only streams the app did not ask for). Audited as
  `oauth.consent.refused`.
- **Composed offer:** on a re-authorization, each stream entry the request names carries
  `requested: true` (display only, bound by `shownDigest`), so a consent screen can show the streams
  already held outside the request in a section of their own. The flag is by stream id, the session
  through the stream tree: a held stream below a requested one has no flag but is in the session.
  The extension contract is unchanged (`apiVersion` 1).

### PostgreSQL: time limits on the database work of API requests (behaviour change, on by default)

- **A database statement issued while serving an API request is stopped after
  `storages.engines.postgresql.statementTimeoutMs` (default 30000 ms), and a transaction left idle
  is closed after `idleInTransactionTimeoutMs` (default 60000 ms).** A request stopped this way
  answers `503 api-unavailable` (no `Retry-After`: the statement was rolled back, a retry is
  correct; narrowing the request is the better answer for an expensive read). Previously a slow
  or runaway query ran for as long as it took, holding its connection even after the client had
  gone away.
- **A streamed response is limited per batch of rows, not as a whole:** a long download (events,
  audit, exports) is unaffected however long it takes the client to read it; only a single batch
  needing more than the limit is stopped. A response already streaming when that happens is cut,
  as on any other mid-stream failure.
- **Not limited:** schema migrations and boot-time index builds, the command-line tools (backup,
  restore, integrity checks, migrations, backfills), account deletion (self-service, admin and the
  auto-deletion sweep), the periodic background jobs and `system.checkPlatformIntegrity`. The
  limits apply to the API, HFS and previews workers of the clustered server (`bin/master.js`);
  the single-process entry points are not limited.
- How to see it acting: each stopped statement logs one warning line with the request and the
  statement text (truncated, never its parameters). Tune with the two keys; `0` switches either
  off. Both must be integers >= 0 (the boot refuses the config otherwise; a non-zero value below
  1000 warns, as seconds typed for milliseconds). Both are sent to PostgreSQL as connection
  parameters. **Behind a connection pooler** (e.g. PgBouncer, which by default refuses a
  connection carrying a startup parameter it does not track), check before upgrading: either let
  the pooler pass both parameters through, or set both keys to `0` and set the limits on the
  database role instead (a pooler told to ignore them drops them, leaving the core unlimited).
- Connections: the unlimited work above runs on a separate small pool, so each of a worker's
  PostgreSQL pools may open up to 2 more connections (at boot for the schema check, and while such
  work runs; idle ones close after 30 s). Leave that headroom in `max_connections`.
- What it bounds: a runaway or orphaned statement, and how long one request can occupy a
  connection. It does not stop many slow requests sent in a row; a per-account cap on requests in
  flight is a separate measure.

### Password checks: a bounded number at a time per API worker

- **Password hashing and verification, and OAuth client-secret verification, run at most
  `auth.passwordCheckConcurrency` at a time per API worker (default 2), with up to
  `auth.passwordCheckQueue` calls waiting for a turn (default 50, at most 10 s).** Beyond that the
  call is refused without checking anything: the API answers `429 too-many-requests` with
  `Retry-After: 5`, the OAuth endpoints answer `503` with `error: temporarily_unavailable` and
  `Retry-After: 5`. Previously a flood of password checks could occupy the worker's whole thread
  pool and CPU, stalling attachments, DNS lookups for webhooks and compression for every account.
- **A refused check is not a failed attempt:** it neither counts on the account's failed-password
  tally nor delays the account, and it never answers `invalid-credentials` or `invalid_client`.
- New answers on existing methods: `auth.login`, `account.changePassword` and the password reset,
  `mfa.recover`, the MFA step-up by password, registration (`auth.register`), and the OAuth token
  endpoint (client secret), introspection and revocation. At the token endpoint the refresh,
  client-credentials and token-exchange grants check the client before using anything, so the
  same request can be retried; an authorization code is single-use and spent by the refused
  exchange (its access is revoked), so the client starts a new authorization.
- Registration hashes the password before its storage transaction opens, so waiting for a turn
  never holds a database connection.
- The limit applies to the API workers of the clustered server (`bin/master.js`); command-line
  tools (backup, restore, migrations, `bin/oauth-client.js`) are never limited.
- Tuning: raising the concurrency only helps with spare CPU cores per worker; keep it below the
  thread pool size (`UV_THREADPOOL_SIZE`, 16 in the Docker image, 4 otherwise): the boot and
  `bin/check-config.js` warn otherwise. `auth.passwordCheckConcurrency: 0` disables the limit.
  Both keys must be integers >= 0, else the boot refuses the config.

### Docs: a zone served by the embedded DNS needs two nameservers

- `INSTALL.md` ("First-boot DNS chain") and `SINGLE-TO-MULTIPLE.md` now say to delegate a zone
  served by the cores' embedded DNS servers to at least two of them: with one nameserver, every
  restart of its core leaves the whole zone unresolvable (`SERVFAIL`) until the core answers again.
  The embedded server does not do zone transfers, so the second nameserver is a second core with
  `dns.active: true`, not a secondary at a DNS provider.

## 2.0.0-rc.86 - 2026-11-17

### Cache invalidation between the processes of a core

- **A process keeps an access, a stream tree or a name only when it is sure to hear its
  invalidation.** The internal message broker now acknowledges each subscription, and a value
  read from storage is cached only if its user's subscription was acknowledged before the read
  started (the first request for a user in a process reads storage, the next ones use the cache).
  Previously an invalidation sent between the subscription and its registration by the broker was
  missed, and the stale value served until its maximum age (`caching:accessMaxAgeSeconds`, 60 s by
  default).
- **A stalled broker is detected.** Each process pings the broker every second; a ping left
  unanswered for about 5 s (5 to 6 s) suspends the caches as a lost connection does (every request reads storage),
  and the next answer flushes them. Previously only a closed connection did, and a broker whose
  event loop was stuck left the caches serving values whose invalidation was not delivered.
- **An invalidation published while its process is disconnected from the broker is sent once the
  connection is back** (up to 10000 per process; beyond that the oldest are dropped, with a
  warning). Previously it was dropped, and the processes that stayed connected kept the old value
  until its maximum age.
- **A user no longer followed is no longer served from the cache.** A process follows at most 8000
  users; reads from the cache now keep a user among them, and a user dropped from them has its
  cached accesses and streams dropped too (before, a user could stay cached without its
  invalidations being received).
- **Names:** the name to account map takes the same guard as accesses and streams (a lookup whose
  read straddles a rename or a deletion no longer caches the old mapping), and account deletion
  clears the account's cache entries again once every removal has completed.
- Debug logs of the message bus no longer print message payloads (an invalidation carries the
  token of an access that is still valid).

### Audit: activity summary for the account owner

- **New method `audit.getSummary`** (`GET /{username}/audit/summary`): activity counts of the
  account's audit trail per hour, day or week (`bucket`), over `[fromTime, toTime)` (`toTime`
  defaults to now), with buckets aligned in a given IANA `timezone` (default `UTC`; weeks start on
  Monday), optionally for some accesses only (`accessIds`, up to 50; a base id counts every version
  of the access). The answer is `summary: { bucket, timezone, fromTime, toTime, buckets }`, one
  bucket per period of the range, zeros included, each `{ time, total, reads, writes, session,
  other, errors }`: `reads` to `other` use the method classes of an access's `usage`, `errors`
  counts the failed calls among them, the batch envelope (`callBatch`) is not counted. Personal
  accesses only (the owner's, or a delegate's personal access); app and shared accesses get
  `forbidden`. A range is limited to 750 buckets (`invalid-parameters-format`); a summary that
  would take too long is refused with `invalid-operation` (`data.reason: 'summary-too-large'`),
  never answered in part; summaries of one account run one at a time, and a few run at once on a
  server: `too-many-requests` (retry later) answers a call arriving while four of the account's
  already wait or while the server's queue of summaries is full, a call that waited more than 10 s
  for its turn, and a summary interrupted twice (no partial answer); with the audit trail off the
  method answers `unavailable-method`. The
  figures count what the platform records (methods the operator's audit filter excludes are not
  counted), so they can differ from the lifetime `usage` counters. Additive, not breaking.

### Backup and restore: authenticated files, signed runs

- **Every file of a backup run is now listed in the run's manifest with its size and hash, and the
  manifest is bound to its run.** `--restore` refuses a run with a file added, removed, resized or
  changed, a `chain.json` entry that disagrees with the run's manifest (users, scope, snapshot
  time), and an encrypted file that was cut short: an encrypted file now ends with a marked final
  block, and each block is tied to its file, its position and its run, so a file truncated at a
  block boundary, an empty file left in place of a real one, or a file swapped between two accounts
  is detected instead of restoring as valid. An account's files are checked before anything of the
  account is written. Backups written by earlier releases restore as before (their runs are
  reported as "file list not verified"); a run written by an earlier release AFTER a run of this
  release in the same chain is refused (`--through-run` restores up to the last verified run).
  A file the backup did not write, found in a run's directory (the backup root included), is
  refused at restore: keep the backup directory for the backup only. A backup now refuses to start
  in a directory that already holds other files (the leftovers of an interrupted full backup:
  remove them or use a new directory), and refuses to complete a run when a file appeared in its
  directory while it was written, so such a file is found when the backup is written, not when it
  is needed. Files that operating systems
  and storage appliances create by themselves (`.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`,
  `.nfs*`, `lost+found`, `@eaDir`, `.snapshot`, `.zfs`, ...) are ignored with a notice.
- **Signed backups (recommended with a recipient public key).** Pass `--signing-key <ed25519 pem>`
  at backup: each run gets a `manifest.sig`; pass `--signing-pubkey <pem>` at restore and
  `--inspect`: every run must then be signed by that key, or the restore is refused. With a
  recipient public key alone, whoever holds that public key and can write to the backup destination
  could replace a run; the backup prints a warning when it is not signed. Generate the pair once:
  `openssl genpkey -algorithm ed25519 -out backup-signing.key.pem` and
  `openssl pkey -in backup-signing.key.pem -pubout -out backup-signing.pub.pem`; keep the private
  key on the backup host, the public key with the restore secret. A chain is signed from its full
  backup on: to start signing, take a new full backup into a new directory. A restore of a signed
  backup without `--signing-pubkey` warns that the signatures are not verified.
- `--inspect` shows, per run, the number of listed files and whether the run is signed;
  `--inspect --verify-files` (with the backup's secret) reads and checks every file.
- The bundled `decrypt-backup.mjs` applies the same checks and stops at the first damaged file,
  naming it; `--ignore-damaged` writes everything else and lists what it skipped; `--signing-pubkey`
  verifies the signatures. Its plaintext mirror restores as an unverified chain.
- New passphrase-encrypted backups use a stronger key derivation (scrypt N = 2^17, about 134 MiB
  of memory once per run at restore); existing backups are unaffected.
- **Upgrade note:** a backup written by this release is restored with this release or later.
  After going back to an earlier release, start a new chain in a new directory: a run that an
  earlier release appends to a chain of this release is refused at restore (`--through-run` stops
  before it; the `decrypt-backup.mjs` of a current run still decrypts the whole chain into a
  plaintext mirror that restores).
- Two backup runs finishing together into the same directory no longer race on `chain.json`: the
  second is refused and left aside, as an overlapping run already was. A `.chain.lock` file older
  than a minute is a leftover of a crashed run and is taken over.
- `--inspect` of a backup written before chains answers FAILED (exit 1), not UNKNOWN (exit 2),
  when its manifest is damaged: plaintext that cannot be read, or bytes that are not JSON once
  decrypted. UNKNOWN is kept for a missing secret, and for a manifest whose decryption fails
  authentication (a wrong passphrase cannot be told apart from an altered file).

### Admin API

- `POST /reg/records` and `DELETE /reg/records/{subdomain}` answer a storage failure with the
  standard `unexpected-error` id (HTTP 500), instead of an `unexpected` id that no other route
  uses.

### Cluster and configuration

- **Upgrade note, multi-core:** the bootstrap bundle written by `bin/bootstrap.js` is now
  authenticated with a new envelope version. A new core must run this release or later to read it;
  the core issuing the bundle may still be older (its bundle is still read).
- Keys stored encrypted at rest (TLS and ACME account keys, authenticator secrets, observability
  credentials, transfer identities): this release READS a new envelope, bound to the row that
  holds it with its tag length pinned (the TLS and ACME keys under a key derived for that purpose
  from `letsEncrypt.atRestKey`, the configured value unchanged), and keeps WRITING the current
  one, so a core of the previous release still reads every row, during an upgrade and after going
  back. A later release starts writing the new envelope: every core of a platform must have run
  this release or a later one before that release is deployed.

### Per-user storage: deleted accounts, closed handles, failed restores

- `bin/backup.js`: an account deleted while a full backup runs is left out of the run, instead of
  being backed up empty and having its directory and empty databases created again on disk.
- SQLite storage: a call that reached an account's database while the server was closing it (a
  busy server letting go of the least used accounts) could fail with `unexpected-error` (HTTP 500);
  the database is now opened again for it.
- `bin/backup.js --restore`: an account whose restore fails once its data is being written (a database
  error, a full disk) is no longer left half-restored. What was written for it is cleared and the
  account is removed from the core's index (and its routing row released), so a new restore starts
  clean; an account that was on the core before an `--overwrite` restore is left empty. The
  restore's error is reported; a failure of the cleanup is logged with what to do next.

### Operators: `DATABASE_URL`, custom stores replacing a built-in one

- **PostgreSQL from `DATABASE_URL`.** When the environment sets `DATABASE_URL` (as Dokku's
  `postgres:link` or Heroku do), each of `storages.engines.postgresql` `host`, `port`, `database`,
  `user` and `password` still at its `default-config.yml` value takes the value of the URL; a value
  set in your configuration (override file, environment variables) wins. A field the URL leaves out
  keeps its configured value; query parameters (`sslmode`, ...) are not read. Boot logs which
  fields came from it (never the values). A `DATABASE_URL` that is not a `postgres://` /
  `postgresql://` URL fails the boot.
- **`custom.dataStores` entry `override: true`.** A custom store whose id is that of a built-in
  store (`local`, `account`, `_audit`) replaces it when its entry sets `override: true`; like the
  built-in, it is then not covered by a `*` permission. Without the flag the entry is not loaded
  and boot logs a warning naming it (the built-in store kept the id before too, but the entry was
  loaded). **Fix:** such an entry used to put its id on the list of stores a `*` permission covers,
  so with a custom entry named `account` or `_audit` an access holding `*` reached the built-in
  account or audit store; it no longer does.

### SQLite storage: large audit pages, legacy stream ids

- A page of events over a stream filter that most rows of a large account meet (the audit trail of
  every access, `streams: [':_audit:accesses']`, on an audit log of a million rows) is read by time
  and stops at the page's end: about 0.1 s instead of 10 s, during which the server answered no
  other call. Same results.
- `events.create` / `events.update` on SQLite, into a stream created before stream ids were refused
  whitespace (2.0.0-rc.85) and whose id holds a space: refused with `invalid-parameters-format`
  (HTTP 400) naming the stream, instead of `unexpected-error` (HTTP 500). Such events cannot be
  stored on SQLite; file them in another stream.

## 2.0.0-rc.85 - 2026-11-16

> **Upgrade advice for operators.** Security release for platforms on the **SQLite** storage engine
> (PostgreSQL platforms are not affected by the two fixes, only by the stream-id rule below). No
> migration and no configuration change; the SQLite audit store rebuilds its list of access /
> action children once per file at first open. **Breaking** only for a client creating stream ids
> holding whitespace, control characters, or the id `..`. Before upgrading a SQLite core, check
> for stored access permissions on lower-cased `:_audit:action-…` ids (they grant nothing after
> the upgrade) and for stream ids holding a space (writing an event there is refused).

### SQLite storage engine: stream ids are matched exactly, case included

- **Security fix.** With the SQLite engine, `events.get` and the stream scope of an access
  matched stream ids without regard to letter case, and matched an id that is part of a longer
  one: an access allowed on stream `diary` could read the events of a stream `Diary`, and `abc`
  matched an event of a stream `abc/def`. Stream ids are now compared whole and
  case-sensitively, as the PostgreSQL engine always did; this also holds for the audit store.
  Accounts holding two streams whose ids differ only by case are the ones
  affected. The id `..` and the empty id match no event (`..` matched every event), and an id
  holding no letter, digit or `-_:.` (such as `/`) now finds its events (it found none).
- With the SQLite engine, the children of `:_audit:actions` are listed with the method's own
  spelling (`:_audit:action-callBatch`, previously `:_audit:action-callbatch`), and an audit query
  needs that spelling. A client that stored an id from an earlier listing must list again.
- With the SQLite engine, `%` and `_` in a `types` class (`note_x/*`) are literal characters, no
  longer wildcards, and `/*` alone is an exact type, not a class.

### Stream ids: whitespace and `..` refused

- **Security fix (SQLite storage engine).** `streams.create` accepted a path-style id
  (`:_cmc:apps:...`) holding a space; the SQLite engine then filed the events of that stream under
  each space-separated part of the id, so they also appeared in another stream. `streams.create`
  now answers `invalid-item-id` for an id holding whitespace or a control character, and for the
  id `..`, on every storage engine; a CMC membership offer naming such a stream id is refused
  (`cmc-membership-permissions-invalid`), since accepting it creates the stream. **Breaking** only
  for a client that created such ids; existing streams are unchanged.
- With the SQLite engine, writing or restoring an event whose stream id is empty, `..`, or holds a
  space or NUL is refused with an error naming the event, instead of being stored under other
  stream ids. A backup taken from a PostgreSQL platform (or a v1 export) that holds such an id
  does not restore onto SQLite until the stream is renamed.

## 2.0.0-rc.84 - 2026-11-13

> **Upgrade advice for operators.** One storage migration on PostgreSQL (the access integrity
> recompute below), run at boot by default; with `migrations.autoRunOnStart: false`, run
> `node bin/migrate.js up` and check `GET /system/migrations-status` before switching traffic. On
> SQLite the same pass runs once at the first start of this version. One new configuration key,
> `account.storageUsed.intervalHours` (default `24`, `0` turns the job off). No breaking change.

### Access integrity after an update

- **Fixed:** the `integrity` of an access that has been updated now verifies on the object the API
  returns (composite `id` and `modifiedBy`), for `accesses.update`, `accesses.get`,
  `accesses.getOne` (the current version, older versions, `includeHistory`) and `accessDeletions`.
  It was computed on the stored form (base id plus internal serial fields), so it did not verify
  with `@pryv/stable-object-representation` once an access had been updated. Hashes of accesses
  that were never updated are unchanged; the stored hashes of updated ones are recomputed once at
  upgrade. A copy returned without credentials (token removed, counterparty URLs rewritten, as in
  `accessDeletions` or an app's listing of accesses it does not hold the token of) cannot be
  re-hashed by its receiver: the value is the server's record, which a holder of the credentials
  can verify after restoring them.
- **Upgrade:** on PostgreSQL the recompute is a migration, run at boot by default. With
  `migrations.autoRunOnStart: false`, run `node bin/migrate.js up` before trusting
  `bin/integrity-check.js`: until then it reports the updated accesses as mismatches. On SQLite the
  recompute runs at the first start of the new version (and in `bin/integrity-check.js` itself).
- **`integrity.algorithm` other than `sha256`:** event integrity computed by the storage layer and
  every check by `bin/integrity-check.js` used sha256 whatever the setting; they now use the
  configured algorithm. With the default `sha256` nothing changes. With `sha512`, events written
  before this release by that path carry sha256 hashes and are now reported by the integrity check
  (they are not recomputed: as for any change of algorithm, items written under another one no
  longer match), while accesses, which were hashed with the configured algorithm, now verify.

### Accesses: per-access usage for the account owner

- **`accesses.get` and `accesses.getOne` return `usage` to the account owner.** With a personal
  access (the owner's own, or a delegate's personal access), every access listed, deletion records
  (`includeDeletions`) included, and the `accesses.getOne` head carry
  `usage: { total, reads, writes, session, other, byMethod }`: approximate lifetime call counts per
  method (`byMethod`, keyed by method id, e.g. `"events.get": 12`) and summed by class (session:
  `auth.*`, `mfa.*`, `oauth.*`, `sso.*`; read: a last segment starting with `get`, `list`, `check` or
  `retrieve`, or equal to `info`, `usernameChanges`, `controlledStatus`, `extIdHolds`; write: a last
  segment starting with `create`, `update`, `delete`, `set`, `replace`, `claim`, `release`, `change`,
  `accept`, `refuse`, `cancel`, `detach`, `dismiss`, `issue`, `notify`, `request`, `reset`, `verify`,
  `test`, `transfer`, `deactivate` or `erase`, or equal to `adminRelease`, `extIdRelease`; anything
  else `other`). Counts are
  written asynchronously after each reply; a batch counts its inner calls, not itself. Absent when
  `accessTracking.isActive` is off, and for app and shared callers (an app still reads its own
  counters through `getAccessInfo`). History snapshots (`includeHistory`) carry no counters. `usage`
  is read-only (refused at creation and update) and not part of an access's `integrity`: a client
  verifying an access's integrity strips `usage` before hashing, as it does `lastUsed`, `calls` and
  `apiEndpoint`. Additive, not breaking.
- **Fixed: history snapshots no longer expose the internal `calls` counters.** `accesses.getOne`
  with `includeHistory`, and a request for an earlier version of an access, returned each
  snapshot's raw storage counters.
- **Fixed: `system.getUserInfo` `callsDetail` reported `null`** for a stored counter of a method no
  longer registered; it now reports the count.

### Storage used per account is computed by the core

- **Fixed: `account.get` `storageUsed` read `{ dbDocuments: 0, attachedFiles: 0 }` for every
  account** unless the operator scheduled `components/api-server/bin/nightly` (the only writer of
  the figure, documented nowhere). The core now runs that pass itself, for its own accounts, in the
  worker that runs its background loops: about 15 minutes after boot, then every
  `account.storageUsed.intervalHours` (new key, default `24`; `0` turns the job off, a value that is
  not a number >= 0 stops the boot). An account that fails is logged and skipped, the pass goes on.
  `bin/nightly` stays, for an operator who turns the job off and schedules it. The figures are right
  after the first pass; nothing to migrate. (`attachedFiles` is in bytes, as before.)

## 2.0.0-rc.83 - 2026-11-12

> **Upgrade advice for operators.** No schema migration, no new configuration key, no breaking
> change. New admin route `GET /system/migrations-status` for deploy checks (see below); with
> `migrations.autoRunOnStart: false`, use it to wait for `node bin/migrate.js up` before switching
> traffic on future releases that ship a migration.

### Service info: whether password reset sends a mail

- **`service.info` advertises `features.passwordResetByEmail` (boolean).** `true` when
  `account.resetPassword` mails a reset link on this core: the reset mail is switched on
  (`services.email.enabled`, `.resetPassword`) and mail is configured (for in-process delivery, an
  SMTP host; otherwise the mail service URL and key). The reset request answers the same either way,
  so an app can now tell "check your mailbox" from "ask the platform operator". An explicit
  `service.features.passwordResetByEmail` in the configuration wins. Older cores omit the field:
  treat absence as unknown.

### Operators: pending storage migrations readable by deploy checks

- **New admin route `GET /system/migrations-status`** (admin key, like the other `/system` routes). It
  answers 200 with `{ migrations: { autoRunOnStart, upToDate, pending, engines: [{ id, currentVersion,
  targetVersion, pending }] } }`: per engine, the schema version recorded, the version this code
  expects, and the migration files not applied yet. The state is read on every call, so a deploy
  script can run `node bin/migrate.js up` and poll until `upToDate` is `true`. Before, a core with
  `migrations.autoRunOnStart: false` booted and served with migrations pending (its schema-dependent
  methods failing) while health checks passed. Nothing else changes: such a core still serves, and
  logs the same warning, now computed from the same summary.
- **Upgrade advice, for every release that ships a migration:** with `autoRunOnStart: false`, run
  `node bin/migrate.js up` and check `/system/migrations-status` before switching traffic.

## 2.0.0-rc.82 - 2026-11-12

> **Upgrade advice for operators.** No schema migration, no new configuration key.
> **BREAKING for cores where a resource server does not exchange tokens yet:**
> `oauth.audienceBoundSessions` now defaults to `true` (see below); set it to `false` explicitly
> there before switching, run `node bin/check-config.js` on the new code.

### OAuth: sessions issued for a resource server are refused at the data API by default

- **BREAKING: `oauth.audienceBoundSessions` defaults to `true`.** A session a registry client's
  authorization naming a resource server (`aud` / `resource`) mints records it
  (`clientData.oauth.audience`, since 2.0.0-rc.73); the data API now refuses such a token by
  default (`403 invalid-access-token`, `WWW-Authenticate: Bearer error="invalid_token"`, on every
  transport): it is meant for that resource server, which exchanges it (token exchange,
  `--can-exchange`) for a session of its own. Sessions minted before the upgrade keep working
  until they expire or their chain refreshes; sessions issued for no resource server, app-account
  clients' sessions and derived sessions are never refused. **Operator action: on a core where a
  resource server does not exchange yet, set `oauth.audienceBoundSessions: false` explicitly**
  (the behaviour of 2.0.0-rc.73 to the previous release); nothing is ended by either value, a
  restart applies it. An absent value now reads as `true`; a value other than `true` / `false`
  still stops the boot.
- **Changed: the boot pass over registry clients.** It warns when a client may obtain tokens for a
  resource server while no client is registered for token exchange (those tokens are refused at
  the data API and nobody can exchange them), and, as before, when the setting is `false` while a
  client may exchange.
- The `bin/init.js` configuration appendix shows `audienceBoundSessions: false` as the opt-out.

## 2.0.0-rc.81 - 2026-11-11

> **Upgrade advice for operators.** No schema migration. **New configuration key**
> `account:autoDeletion:inactivity:countAppUse` (default `false`): from this release app accesses no
> longer keep an account active for auto-deletion; set it to `true` to keep the previous rule.

### Auto-deletion: only personal use keeps an account active

- **Changed: inactivity counts the account's personal use only.** An account's last activity
  (`lastActivity` in `account.getAutoDeletion`, the clock of an `inactivity` schedule) was the latest
  use of its `personal` and `app` accesses. It is now the latest
  use of its `personal` accesses: the holder's sign-ins and personal tokens, and a delegate's own
  token. An app syncing in the background is not the holder using the account: `app` accesses
  (the holder's apps, OAuth sessions, apps a delegate granted) count only with the new per-core
  setting **`account.autoDeletion.inactivity.countAppUse`** (default `false`). `shared` accesses
  still never count.
- **Changed: the `lastActivity` breakdown.** `personal` is the holder's personal accesses,
  `delegate` a delegate's own token only, `app` every app access (an app a delegate granted
  included, it was under `delegate`). `app` is reported even when it does not count; `max` and `by`
  come from counted use only.
- **Transition:** the recorded maximum never moves backwards, so an account kept active by app use
  until now keeps that date; only later app use stops counting. **Operators who rely on app use**
  to keep accounts active: set `countAppUse: true`.

## 2.0.0-rc.80 - 2026-11-11

> **Upgrade advice for operators.** No schema migration, no new configuration key. OAuth grants and
> sessions of operator-registered clients gain a `clientData.oauth.client` stamp (below); nothing to
> do on the core. As announced with 2.0.0-rc.73, a later release is planned to default
> `oauth.audienceBoundSessions` to `true`: set it explicitly where it is not set yet.

### OAuth: an operator-registered client's grant and sessions name it

- **Added: `clientData.oauth.client = { name?, origin: "operator" }` on the consent grant and every
  session of a registry client the operator registered**, as a metadata-document client's already carry
  `{ name?, host, url }`. `name` is the name the operator registered (`clientName`, else the first
  language of `name`), never one taken from a request. A metadata-document client's stamp now also
  carries `origin: "metadata-document"` (a stamp written before has none; its `host` tells it
  apart), so `origin` names the kind of every new stamp. An account app names a connected app by it,
  the access name `oauth-grant:<clientId>` / `oauth:<clientId>` being no name. A snapshot, server-owned,
  refused by `accesses.update`: a refresh stamps the new session from the client row as it stands, a
  consent stamps the grant again, so a grant made before this carries it from its next consent and
  its sessions from their next refresh. A derived session (token exchange) carries none.

## 2.0.0-rc.79 - 2026-11-11

> **Upgrade advice for operators.** No schema migration (`migrations.autoRunOnStart: false` needs
> no step). **New configuration keys** `cmc:memberAccess:mintBurst` (default 5000),
> `cmc:memberAccess:askRatePerMinute` (3000) and `cmc:memberAccess:askBurst` (10000); the default of
> `cmc:memberAccess:ratePerMinute` goes from 30 to 1000 and it now counts new member accesses for
> the whole core, not every request per worker process. **Where `ratePerMinute` was tuned to be
> strict, set `mintBurst` too.** **Changed: a CMC member access ask past its budget answers `429`
> `too-many-attempts` with `Retry-After`** instead of `400` (`error.data.id` unchanged), and
> `Access-Control-Expose-Headers` now lists `Retry-After`, so browser clients can read the wait.
> **OAuth:** the owner consenting at their own address alias held by another app is refused
> `address-alias-held` instead of `audience-account-mismatch`. As announced with 2.0.0-rc.73, a later
> release is planned to default `oauth.audienceBoundSessions` to `true`: set it explicitly where it
> is not set yet.

### OAuth: a consent at the owner's own address alias held by another app names that case

- **Changed: the account owner consenting at one of their address aliases that another app's grant
  holds is refused `403 access_denied` with `reason: address-alias-held`** ("the requested address
  is one of this account's address aliases, already used by another app") at `/oauth2/authorize/offer`
  and `/accept`, audited as `oauth.consent.refused` with that reason. Before, it was answered
  `audience-account-mismatch` ("names another account's address"), which reads wrong to the owner.
  Every other case keeps the shared `audience-account-mismatch`: another account signing in at that
  address, another account's alias, an access alias, a former username, and a consent that loses the
  write race for an unheld alias (one that reads the winner's grant already written gets
  `address-alias-held`). The owner lists the alias and the app holding it
  (`account.addressAliases.list`, `heldBy`), so the distinct answer reveals nothing new.

### CMC group accounts: member access budgets for bulk reads

- **Changed: asking again for a live member access no longer counts as a new one.** A membership has
  two budgets, counted for the whole core (shared by its API workers) as a burst from idle then a
  sustained rate: new member accesses (`cmc:memberAccess:mintBurst`, default 5000, then
  `cmc:memberAccess:ratePerMinute`, default 1000 a minute) and requests of any kind, re-asks of a live
  access included (`cmc:memberAccess:askBurst`, default 10000, then
  `cmc:memberAccess:askRatePerMinute`, default 3000 a minute; raised to the new-access budget, with a
  log line, when set lower). A re-ask answered with the recorded access gives its new-access token
  back, and so does an ask that fails. Before, every trigger counted against `ratePerMinute` (30 a
  minute per membership, per worker process), re-asks included, which bounded a pass over 10,000
  patients to hours. `ratePerMinute` keeps its name and unit, but now counts new accesses only and for
  the whole core. **Operators who had tuned `ratePerMinute` to be strict: set `mintBurst` too**; the
  former "at most N from idle" is `mintBurst: N`.
- **Changed (behaviour, not breaking): a spent budget answers `429` `too-many-attempts`** with a
  `Retry-After` header and `error.data.retryAfterSeconds`, instead of `400` `invalid-operation`.
  `error.data.id` is unchanged (`cmc-member-access-rate-limited`), so clients that key on it keep
  working. An ask admitted while the new-access budget was spent, because its patient had a live
  member access, that turns out to need a new one fails its trigger with
  `cmc-member-access-rate-limited` and `retryAfterMs` in the failure detail (milliseconds, like the
  other waits recorded on the trigger).
- **Fixed:** a member access ask whose `events.create` failed after the write-time check (an event id
  already taken, a storage error) left that patient answering `cmc-member-access-in-flight` to the
  membership for a minute, and kept its new-access token. Both are now released on the failure.
- **Fixed:** asking again for a patient once the previous member access had expired (and its record
  had been settled by the periodic pass) failed `cmc-member-access-peer-rejected` (`409`
  `item-already-exists`): the expired access still held its name on the patient's core. The expired
  access of that name is now deleted through the grant and the access minted again, once. A live
  access holding the name is still never deleted.
- **Changed: `Access-Control-Expose-Headers` is now `API-Version, Retry-After`**, so a browser client
  can read the wait of a `429` (member access budgets, the public email lookups, login attempts).
  `Retry-After` is not a CORS-safelisted response header; before, a cross-origin page could not read
  it.
- One `info` log line (`cmc/memberMintBudget: bulk minting by membership <id>`) when a membership
  falls below half its new-access burst, at most once a minute per membership, for operators who
  alert on bulk minting. The budgets pace a membership; what ends its reach is its expiry and its
  revocation.
- Internal: the member ledger record of a (membership, patient) pair is read by an id derived from
  the pair, instead of a scan of the whole ledger on every ask (records written by an earlier release
  are found by a scan, then moved); the ledger read no longer stops silently at 100,000 records, so
  the sweep and the reuse see every record; one load of the group's accesses per ask instead of two,
  and no ledger write for a re-ask whose record is unchanged. Settled records at their pair's id are
  pruned once their membership is gone or expired.

## 2.0.0-rc.78 - 2026-11-09

> **Upgrade advice for operators.** No schema migration (`migrations.autoRunOnStart: false` needs
> no step), no new configuration key. **Changed: public email lookups** (`check_email`, the
> email-to-username routes, `/reg/cores?email=`, and the registration email gate's challenge for an
> address that has an account) now share one budget of 30 requests a minute per client address;
> past it they answer `429` `too-many-attempts`. A client that tests many addresses in a burst (a
> bulk import, a sign-up form that checks on each keystroke) should throttle or handle the `429`.
> `auth.emailCheck` and `auth.cores` are no longer accepted inside a batch call or over socket.io.
> **CMC:** a single-use link now accepts one accepter only, also when two accepts arrive at the
> same moment. As announced with 2.0.0-rc.73, a later release is planned to default
> `oauth.audienceBoundSessions` to `true`: set it explicitly where it is not set yet.

### Public email lookups within a per-address budget

- **Changed: the public email lookups share one per-address budget**: `GET /reg/{email}/check_email`,
  `GET /reg/{email}/username`, `GET /reg/{email}/uid`, `GET /reg/cores?email=` (a lookup by
  `username` does not count) and, when the registration email gate is on, `POST /reg/email-challenge`
  (it refuses an address that has an account). Each client address (an IPv4 address, or the /64 of an
  IPv6 one) may make 30 such requests a minute through them together, valid or not, found or not;
  past it every one of them answers `429` `too-many-attempts` with `Retry-After` and
  `data.retryAfterSeconds` until the window ends. The budget is per core: in hashed mode on a
  multi-core platform, the `307` of the username routes sends the client to the home core, which
  counts the lookup once more. Before, an address could test emails at request rate, and the
  username routes map an email to a username.
- **Changed: `auth.emailCheck` and `auth.cores` are refused inside a batch call and over socket.io**
  (`invalid-operation`), as the credential methods already are: they are served over their own HTTP
  routes only, where the budget applies.

### CMC: one accepter per single-use link, also for accepts sent at once

- **Fixed:** two accepts from two different people written at the same moment on one single-use
  link could both pass the link's check and both open a relationship: the link only turns
  `consumed` once the first accept is handled. The first accept now takes the link as it is written;
  another accepter's accept that arrives meanwhile fails with `cmc-capability-consumed`, as it does
  once the link is consumed. The same accepter's accept delivered again still passes (it heals its
  relationship in place). If the first accept fails before the link is consumed, the link takes other
  accepters again a minute later. Open-link invites and refusals are unchanged.

## 2.0.0-rc.77 - 2026-11-09

> **Upgrade advice for operators.** No BREAKING change, no schema migration
> (`migrations.autoRunOnStart: false` needs no step). **New, opt-in: `oauth.perUserIssuer`**
> (default `false`, nothing changes while it is off; platform-wide, refused at boot and by
> `check-config` on a dnsLess core or without `dns.domain`). Before turning it on, make the consent
> UI accept `pryvApi` on every account host (app-web-user-account: `trustedApiOrigins`) and turn it
> on on every core; turning it off later, or leaving one core off, ends the refresh chains issued at
> a per-user issuer (the apps authorize again). **Behind a proxy that rewrites `Host`:** the
> `421 wrong_core` of `/oauth2/token` and `/oauth2/authorize` on an account's own host now reads
> `X-Forwarded-Host` from a proxy listed in `http.trustedProxies`. **Audit:** a streamed call the
> client cuts short is now audited as an error (`client-closed-request`), no longer as a success.
> **HF series:** points written through a former username right after a username change are
> gathered under the new one. As announced with 2.0.0-rc.73, a later release is planned to default
> `oauth.audienceBoundSessions` to `true`: set it explicitly where it is not set yet.

### OAuth: an account's own host as its issuer (`oauth.perUserIssuer`, opt-in)

- **Added: `oauth.perUserIssuer`** (default `false`, platform-wide, DNS topology only: refused at
  boot and by `check-config` on a dnsLess core or without `dns.domain`). On, a request at
  `https://<name>.<dns.domain>`, where `<name>` is an account or an address alias served by this
  core (one label of username shape, not a name the platform answers itself, no explicit port;
  `Host`, or `X-Forwarded-Host` from a trusted proxy), is served by the issuer
  `https://<name>.<dns.domain>`: both discovery documents name it and their endpoints under it
  (`Vary: Host, X-Forwarded-Host` on every discovery answer while it is on); `/oauth2/authorize`
  puts it in the signed state, in `iss` and in `pryvApi`, and refuses `invalid_target` a
  `resource` / `aud` on another host; `/oauth2/authorize/offer`, `/accept` and `/refuse` answer
  `400 invalid_request` `reason: issuer-mismatch` at another issuer than the authorization's, and
  only the account the host names consents there (its username, or a consent adopting the address
  alias of that host; otherwise `403 audience-account-mismatch`, audited as `oauth.consent.refused`
  `reason: issuer-account-mismatch`); RFC 9207 `iss` on every redirect,
  and a code or refresh token is redeemed at its issuer only (`invalid_grant` elsewhere; a refresh
  token refused so is not used up); the id_token `iss` is that issuer. A `private_key_jwt`
  assertion names the issuer of the host it is presented at, or the endpoint's URL, at
  `/oauth2/token`, `/oauth2/revoke` and `/oauth2/introspect` alike. Every other host keeps the
  configured issuer, and so do the answers of introspection (`iss`), revocation and the token
  exchange. Off, nothing changes. Before turning it on, the consent UI must accept `pryvApi` on
  every account host (app-web-user-account: `trustedApiOrigins`). Turning it off later (or leaving
  one core off) ends every refresh chain issued at a per-user issuer (`invalid_grant`: the apps
  authorize again) and every consent in flight there; turning it on ends nothing.
- **Changed: the `421 wrong_core` of `/oauth2/token` and `/oauth2/authorize` on an account's own
  host reads the client-facing host** (`X-Forwarded-Host` from a proxy listed in
  `http.trustedProxies`, else `Host`), the host the per-user issuer reads: behind a trusted proxy
  that rewrites `Host`, a request for an account of another core is now answered `421` there too.

### Audit of streamed calls cut by the client

- A streamed call (`events.get` and other calls answered as a stream) whose client closes the
  connection before the response is complete is now audited as an error (`audit-log/pryv-api-error`,
  error id `client-closed-request`) instead of as a successful call. The id is new; it is never sent
  to a client, since nobody is left to read it.

### HF series across a username change

- **Fixed: points written through the former username right after a username change are no longer
  left under it.** The HF server keeps the series credentials it resolved for a while; until it
  learns of the change, a write through the former name still went to the former name's series,
  after the core had moved them under the new one, and those points were read under neither name
  until the next username change (or `bin/gather-former-series.js`). The HF server now moves them
  under the new name when it learns of the change. A write already in progress at that very moment
  can still land under the former name (gathered as before).

## 2.0.0-rc.76 - 2026-11-08

> **Upgrade advice for operators.** **BREAKING (registration): a new username of the exact shape
> `a-` + 8 lower-case letters or digits is refused** (registration, `account.changeUsername`,
> `/reg/{name}/check_username`); it is the shape of the new address aliases. Existing accounts keep
> their name. **Right after the upgrade, on each core**, run `node bin/reconcile-user-cores.js
> --address-alias-shape` (add `--config config/host-config.yml` where the core layers one; read
> only, safe with the API running). It prints `usernames of that shape` and `aliases of that
> shape`, with the names when there are any; 0 and 0 is the expected result. A current username of
> that shape is harmless. An alias of that shape found before any owner has minted an address
> alias is a former username (an account renamed earlier): from this release on it is read as an
> address alias of its account (listed, counted in its budget, deletable by the owner, adoptable by
> an OAuth consent); look at those accounts before their owners mint aliases, since the tool cannot
> tell the two apart afterwards. No new configuration key (`accesses.maxAliasesPerAccount` also
> bounds the address aliases, at most 10 per account), no schema migration
> (`migrations.autoRunOnStart: false` needs no step). **Address aliases** are owner-only account
> methods (`account.addressAliases.create` / `.list` / `.delete`, personal token); the platform
> routes `<alias>.<dns.domain>` to the account's core and the embedded DNS answers it, like a
> username. **Adapter routes:** an adapter's early answer to a large upload (e.g. a `401` before it
> reads the body) is relayed instead of `502`; still one connection to the sidecar per request.
> The mail templates render their text part with `html-to-text` 10 (internal, no option changed).
> As announced with 2.0.0-rc.73, a later release is planned to default
> `oauth.audienceBoundSessions` to `true`: set it explicitly where it is not set yet.

### Adapter routes: an early answer to an upload is relayed

- **Fixed: an adapter that answers before reading a large request body (e.g. a `401` ahead of the
  upload) could reach the client as `502 adapter <name> unreachable`.** The sidecar's own status and
  body are relayed.

### Address aliases: addresses of an account other than its username

- **Added: `account.addressAliases.create` / `.list` / `.delete`** (`POST`, `GET
  /{username}/account/address-aliases`, `DELETE /{username}/account/address-aliases/{alias}`;
  personal token only). The server mints the name (`a-` + 8 letters or digits; no value is taken
  from the request), at most 10 per account (`400 invalid-operation`, `data.addressAliasesLimit`,
  past that; `accesses.maxAliasesPerAccount` bounds it too). An address alias is an address of the
  account like its username: the platform routes `<alias>.<dns.domain>` to the account's core and
  the embedded DNS answers it. The list gives each alias with its `apiEndpoint` and `heldBy`
  (`null`, or the access that holds it: `{ accessId, clientId }`, `clientId` when it is an OAuth
  grant). Deleting one releases the name, then withdraws the grant that holds it (its sessions and
  refresh chains end; `relatedDeletions` lists the deleted accesses); a consent adopting it at that
  moment is refused. Signing in, or using a token without that alias, at an address alias is
  refused.
- **BREAKING (registration): a new username of the exact shape `a-` + 8 letters or digits is
  refused** (registration, `account.changeUsername`, `/reg/{name}/check_username` reads it
  reserved), like the access-alias shape `r-` + 8. Existing accounts keep their name. A former
  username of that exact shape (an account renamed before this release) is read as an address alias
  of its account from this release on: listed, counted in the budget, deletable by the owner (which
  makes the former name unroutable) and adoptable by a consent. **Before upgrading**, run `node
  bin/reconcile-user-cores.js --address-alias-shape` on each core (read only, safe with the API
  running; run it with this release's image against the core's storage, or right after the upgrade
  before any address alias is minted): it lists the usernames and aliases of that shape; zero is the
  expected result.
- **Added: an OAuth consent at an address alias adopts it.** A per-user resource
  (`https://<alias>.<host>/...` under a `{username}` audience entry) whose label is one of the
  signed-in account's address aliases is accepted at `/offer` and `/accept` when no access holds
  it, or when this client's grant holds it already (a re-authorization at the same address); the
  registry grant then carries it as its alias, whatever the client's `subjectType`: the app's
  subject (introspection `sub` is the alias string), `api_base`, the token's address and the
  audience are that one name, and the tokens are used at that address only. One grant per address
  alias: an alias another grant holds, another account's, or a former username is refused `403
  audience-account-mismatch`. The signed-in `/offer` answers `addressAlias` when the consent adopts
  one; a current grant that carries another alias, or none, is a change of subject
  (`subjectChange`, `acknowledgeSubjectChange` required, from `pseudonym` to `pseudonym` included),
  and so is a consent at the username's address over a grant that adopted an address alias (a
  `pairwise` client's new grant gets a minted alias, a `public` one none); the replaced grant's
  alias is released with it. Withdrawing the grant releases its address alias. A grant that expired,
  or that was made before its client was revoked and registered again, is replaced at the next
  consent without releasing its address alias: a consent at that address adopts it again. An
  app-account (CMC) client is refused an address alias at `/accept` (its `/offer` composes registry
  consents only). The token exchange accepts the address alias its subject's grant adopted.

## 2.0.0-rc.75 - 2026-11-06

> **Upgrade advice for operators.** No BREAKING API change, no new configuration key, no schema
> migration (`migrations.autoRunOnStart: false` needs no step). **Per-user resource addresses:** an
> OAuth client's `allowedAudiences` (a registry client's `--audience`, or the metadata-document
> template's `client.allowedAudiences`) may hold `https://{username}.<host>/...` entries, bound at
> consent to the signed-in account; add such an entry only once every core of the platform runs
> this release (an older core matches it to nothing). A per-user entry is the same on every core.
> Resource servers may send `subject_token_resource` at the token exchange. **Adapter routes on
> per-user hosts** (`https://<username>.<dns.domain>/adapter/<name>/...`): the core sets
> `X-Adapter-Name` and `X-Adapter-Base` on the forwarded request and drops client-sent copies;
> **upgrade each core before the sidecar next to it starts reading these headers** (an earlier core
> forwards client-sent copies). Recognition needs `dns.domain`: a dnsLess core or a core without
> it treats every host as a platform address (one boot warning when adapter routes are
> configured). An ingress in front of the core that routes adapter paths around it loses this
> triage: every request through it is a platform address, and the sidecar must not derive an
> account from `Host` (`docs/nginx-ingress-sample.conf` clears both headers). On such a host, an account of
> another core answers `421 wrong-core` (adapter paths, with `coreUrl`) or `421 wrong_core`
> (`/oauth2/token`; `/oauth2/authorize` shows a static page), with `Retry-After` from
> `dns.defaultTTL` (300 s by default): a client retries the same address once DNS has moved.
> Every core now advertises its `dns.staticEntries` names and its OAuth issuer label to its
> siblings, which refuse them as usernames at registration and rename (the platform-config
> snapshot and its hash are unchanged). `accesses.checkApp` reads `:local:<id>` as `<id>`, as
> `accesses.create` stores it. As announced with 2.0.0-rc.73, a later release is planned to default
> `oauth.audienceBoundSessions` to `true`: set it explicitly where it is not set yet.

### Adapter routes: per-user addresses

- **Added: adapter routes name the addressed account.** On a per-user host (hosts of the form
  `<name>.<dns.domain>`: `https://<username>.<dns.domain>/adapter/<name>/...`) the core sets
  `X-Adapter-Name` (the addressed name, lowercased) and `X-Adapter-Base` (the route's base as
  addressed, without a final dot, e.g. `https://alice.example.com/adapter/calendar/`) on the forwarded
  request; client-sent copies, in any `-` / `_` spelling, are dropped on every adapter request, a
  trusted proxy's included. A service, core or hosted-site host, a host under any other domain, and
  every host of a dnsLess core or of a core without `dns.domain` stay platform addresses (neither
  header). **Upgrade each core before the sidecar next to it starts reading the two headers**: a core
  of an earlier release forwards client-sent copies.
- **Added: `421 wrong-core` on an adapter route addressed to an account of another core**, with
  `Retry-After` (`dns.defaultTTL`, 300 s by default) and `coreUrl`, for every method, without
  contacting the sidecar, never a redirect (`{ "error": { "id": "wrong-core", "message", "coreUrl" } }`,
  the API's shape). The client retries the same address once its name resolves to that core;
  `coreUrl` identifies the core and is not a retry target (it is omitted, with its own message, when
  that core has no usable URL). No CORS header, like every answer of the core on adapter paths. A
  name the platform does not map is forwarded like a local one. A placement lookup failure answers
  `500 unexpected-error`, not forwarded.
- **Added: `/oauth2/token` and `/oauth2/authorize` on the host of an account another core serves**
  (a client holding an earlier DNS answer): `/token` answers `421 { "error": "wrong_core",
  "error_description", "coreUrl" }` with `Retry-After` (`dns.defaultTTL`, 300 s by default) before
  any code or refresh token is read; `/authorize` answers `421` with the same `Retry-After` and a
  static "this address has just moved" page (no redirect, no form). The host is read as for adapter routes; service and core hosts
  and other domains are unchanged.
- **Documented: `/service/info.adapters` lists adapter bases in the `{username}` template form**, as
  the operator sets them in `service.adapters` (passed through unchanged). See
  `docs/adapter-routes.md` "Per-user addresses and the addressed account" and `docs/oauth2.md` § 1.

### OAuth: per-user resource addresses

- **Added: a registered audience may name each account's own address.** An `allowedAudiences`
  entry (a registry client's `--audience`, or the metadata-document template's
  `client.allowedAudiences`) of the form `https://{username}.<host>[:port][/path][?query]`
  (exactly one `{username}`, as the first host label, at most 462 bytes) matches a requested `aud`
  / `resource` whose first host label has the shape of an account name; the address is stored, in
  the entry's spelling with that label, as any audience. Exact audiences keep working beside it and
  are matched first: a value equal to an exact entry binds no account. Any other placement of
  `{username}` is refused when the client is written.
- **Added: such an address is bound to the signed-in account at consent.** The signed-in
  `/oauth2/authorize/offer` and `/oauth2/authorize/accept` refuse it unless its label is the
  account's current username and not a name the platform answers itself (a service host, a core
  id, a static DNS entry, an OAuth issuer label, a hosted site): `403 { "error": "access_denied",
  "error_description": "the requested resource names another account's address", "reason":
  "audience-account-mismatch" }`, before anything is written, audited as `oauth.consent.refused`
  with that reason and no username. A former username is not accepted for a new authorization;
  existing authorizations keep their address after a username change, including at the token
  exchange. An authorization whose audience the client's list no longer holds
  (or whose client is gone) answers `400 invalid_target`, `reason: "audience-not-listed"`, at the
  signed-in `/offer` and at `/accept` (restart the flow). Introspection `aud`, the token
  response and the data API flag `oauth.audienceBoundSessions` treat the address as any audience.
- **Added: token exchange accepts a subject token issued for such an address** when the resource
  server lists the matching entry; on the home core the address must name the subject account (its
  current username, or a former username it still holds) (`invalid_grant` otherwise, audit reason
  `audience-account-mismatch`).
- **Added: token exchange accepts `subject_token_resource`**, the resource URL at which the
  resource server received the subject token; when given it must be the token's `aud` (`400
  invalid_target`, "the subject token was not issued for the resource it was presented at", audit
  reason `subject-resource-mismatch`), so a token issued for one account's address is not exchanged
  when presented at another's. Checked before the home core is named. `resource` / `audience`
  keep naming this server. See `docs/oauth2.md` § 1c "Per-user addresses" and § 1e.
- **Changed: a name another core of the platform answers itself is refused as a username on every
  core.** Each core now advertises its `dns.staticEntries` keys and its OAuth issuer label to its
  siblings, so registration, the username check and the username change refuse a sibling's names as
  they already refused this core's own, and no core reads `<name>.<dns.domain>` as an account. A core
  of an earlier release ignores its siblings' names until it is upgraded. These names are answered
  by the DNS before usernames, so an existing account under one was already unreachable at that
  host.

### `accesses.checkApp` reads stream ids as `accesses.create` stores them

- **`accesses.checkApp` canonicalises the requested stream ids** the way `accesses.create` and
  `accesses.update` do (`:local:<id>` is `<id>`). An app requesting `:local:<id>` now matches the app
  access created from that same request, instead of being reported as mismatching (and asked for
  consent again) at every sign-in. `checkedPermissions` carry the canonical ids, with `defaultName`
  or `name` resolved as before. A request naming the same stream twice in any spelling is refused
  with the error `accesses.create` gives it (`invalid-request-structure`), instead of being checked:
  the same refusal as before, one step earlier (the create that followed the check failed with it).

## 2.0.0-rc.74 - 2026-11-05

> **Upgrade advice for operators.** No BREAKING API change. One new configuration block, off by
> default: `oauth.clientMetadataDocuments` (`mode: 'off'`; `allowList` serves the hosts of
> `allowedHosts` only, `any` serves any https host). Its other keys and defaults: `allowedHosts: []`,
> `deniedHosts: []`, `cacheSeconds: 3600`, `staleGraceSeconds: 86400`, `negativeCacheSeconds: 60`,
> `fetchTimeoutMs: 5000`, `maxDocumentBytes: 16384`, `fetchesPerMinute: 60`,
> `newClientsPerMinute: 10`, `unconsentedRowSeconds: 3600`, `authMethods: [none, private_key_jwt]`,
> and the `client` template (`scope: ''`, `allowedAudiences: []`, `launchTypes: []`,
> `subjectType: pairwise`, `maxEntries: 200`, `offlineAccessAllowed: true`, `accessTokenTTL`,
> `refreshTokenTTL`, `refreshTokenAbsoluteTTL` `null`, `regions: []`). The block is platform-wide
> (identical on every core, except `client.allowedAudiences`); with a mode other than `off`,
> `client.scope` and `client.allowedAudiences` are required and the boot stops on a block that
> does not check: run `node bin/check-config.js` on the new code before switching.
> `bin/oauth-client.js template-from <clientId>` prints a `client` block from an existing registry
> client, and `check-metadata <url>` fetches and checks a document without writing anything. A
> consent UI must show `client.metadataHost` next to the name of such a client. `RS256` joins the
> accepted `private_key_jwt` assertion algorithms of every client (nothing to configure). A
> client id may no longer start with `url~`. A revoked client's codes and refresh tokens stay
> refused when its id is registered again; the revoke time carries a five-second margin, so keep
> the CLI host and the cores NTP-synced. On a multi-core platform, `/oauth2/authorize/offer` and
> `/accept` answer `421 wrong_core` (with `coreUrl`) for an account of another core: a consent UI
> ends the flow there with a message and a way back to the app. The OAuth surface (`/oauth2/*`,
> `/.well-known/*`) answers CORS without credentials. Server-created streams carry `created`,
> `createdBy`, `modified`, `modifiedBy`; those stored earlier read with the data store defaults
> (nothing to migrate). No schema migration, so `migrations.autoRunOnStart: false` needs no step.
> As announced with 2.0.0-rc.73, a later release is planned to default
> `oauth.audienceBoundSessions` to `true`: set it explicitly where it is not set yet.

### OAuth consent: an account served by another core gets its own answer

- **Fixed: the consent of an account served by another core looped back to the sign-in.** On a
  multi-core platform, a user who opened an authorization issued by another core than their own
  (an app using another region's address) signed in successfully, then the signed-in
  `/oauth2/authorize/offer` and `/oauth2/authorize/accept` answered the uniform `authenticated:
  false` / `401`, which a consent UI reads as an ended session. Both now answer `421 { "error":
  "wrong_core", "error_description", "coreUrl" }` (the account's core) when the name is not an
  account of this core and the platform names another core with a usable URL for it; a name no
  core serves keeps the uniform answers. The flow cannot move to that core (the state is bound to the issuing core): a
  consent UI ends it with a message and a way back to the app. The answer says no more than the
  wrong-core answer of `/:username/*` already says. Audited as `oauth.consent.refused` with
  `reason: "wrong-core"`. See `docs/oauth2.md` § 1, "Accounts served by another core".

### Socket.IO: no lost notifications for a client that connects while another leaves

- **Fixed: a Socket.IO client could stop receiving change notifications** (`eventsChanged`,
  `streamsChanged`, ...) for good when it connected to an account while the last other client of that
  account was disconnecting. It stayed connected and could still call methods, but no notification
  reached it until it reconnected. Every connected client now receives them.

### OAuth: client metadata documents (an https URL as `client_id`)

- **Added: client metadata documents (`oauth.clientMetadataDocuments`, default `off`).** With
  `mode: allowList` (the hosts listed in `allowedHosts`) or `mode: any`, `/oauth2/authorize`,
  `/oauth2/token` and `/oauth2/revoke` accept an https URL as the `client_id` of a client that is
  public (PKCE) or confidential (`private_key_jwt` against the document's `jwks_uri` or inline
  `jwks`). The server fetches the JSON document at that URL (https only, no redirect followed,
  16 KiB, 5 s, private addresses refused, 10 fetches a minute per host), takes the client's identity
  and display fields from it and what the client may be granted from the operator's template
  (`oauth.clientMetadataDocuments.client`: scope, audiences, launch types, subject type, ceiling,
  lifetimes, regions), never from the document. Such a client never holds more than a registry
  client may: no introspection, no token exchange, no allowed feature, an audience list. The URL rules
  (normal form, a path, no IP literal, not a host of the platform, ...) and the document rules are in
  `docs/oauth2.md` § 1f; the URL is the client's id on the wire (introspection's `client_id`, an
  id_token's `aud` / `azp`). The URL needs a path other than `/`; the document may be served as
  `application/json` or an `application/<subtype>+json` type; its redirect URIs are https (or plain
  http on a loopback host) only. The auth method is the singular `token_endpoint_auth_method` when
  present, else taken from `token_endpoint_auth_methods_supported` preferring `private_key_jwt`,
  else `none`. A `deniedHosts` entry without a port denies every port, and a `*.d` deny entry denies
  `d` and every depth below it (allow entries stay as narrow as written). A row written before any
  consent is provisional: at most `newClientsPerMinute` (10) new rows a minute per core, deleted
  past `unconsentedRowSeconds` (3600) unless a user consented or the operator ran
  `refresh-metadata`.
- **Added: `client.origin`, `client.metadataUrl`, `client.metadataHost` (and `metadataHostUnicode`)
  in the `/oauth2/authorize/offer` answer** for such a client. A consent UI must show the host next
  to the client's name, never the name alone.
- **Added: `clientData.oauth.client` (`{ name?, host, url }`) on the grant and every session minted
  for such a client** (not on a derived session), server-owned like the rest of `clientData.oauth`:
  an account app names the connected app by it.
- **Added: `client_id_metadata_document_supported: true`** in both discovery documents while the mode
  is not `off`.
- **Added: `RS256`** joins the accepted `private_key_jwt` assertion algorithms for every client
  (bound to RSA keys of 2048 bits or more), advertised in `token_endpoint_auth_signing_alg_values_supported`.
- **Added: audit events `oauth.client.metadata_fetched` and `oauth.client.metadata_refused`**
  (syslog only); `oauth.consent.shown` carries `metadataUrl` and `metadataHost` for such a client.
- **Added: `bin/oauth-client.js check-metadata`, `refresh-metadata`, `template-from`, and `list
  --origin metadata-document [--host <h>]`;** `show`, `revoke`, `suspend`, `resume` and `purge-grants`
  take such a client's URL; `update` and `rotate-secret` refuse it.
- **Changed: a client id may not start with `url~`** (reserved for these clients' stored keys).
- **Changed: a revoked client's authorization codes and refresh tokens issued before the revoke are
  refused even when the client id is registered again** (or, for a client metadata document, when
  its row is re-created); a pre-revoke consent is not reused, the user is asked again. Every client
  kind. The epoch carries a five-second clock margin: codes, refresh tokens, sessions and consents
  issued up to five seconds after the revoke are void too (keep the CLI host and the cores
  NTP-synced).

### System streams carry the properties the stream schema requires

- **Fixed: streams the server creates itself lacked `created`, `createdBy`, `modified` and
  `modifiedBy`**: the cross-account messaging tree (`:_cmc:`, `:_cmc:inbox`, `:_cmc:apps`, the
  `:_cmc:_internal…` streams and the streams created on demand under them: app scopes, chat and
  collector anchors, capability offers and responses), the emails container `:_emails:`, the
  account-delegation and shared-secrets namespaces, so a client validating `streams.get` against
  the published stream schema rejected them. Such streams are now stamped when created (the time of
  creation, `createdBy` / `modifiedBy` `'system'`, or the acting access where one is known), and a
  server-side update without its own stamp records `modified` and `modifiedBy` `'system'`.
  **Existing accounts:** streams already stored without these properties read with the data store
  defaults (`created` / `modified` `10000000.00000001`, `createdBy` / `modifiedBy` `'unknown'`), as
  for the store streams fixed in 2.0.0-rc.72; nothing to migrate.
- A stream taken out of the trash because a new access names it in a permission (with
  `defaultName`) now records that change (`modified`, `modifiedBy` the acting access).
- **Fixed:** when that permission names a trashed stream of another data store (`:<store>:<id>`), the
  stream is now taken out of the trash in its own store. Before, a local stream with the same id was
  untrashed instead, or the request failed when there was none. Only data stores that support trash
  are concerned; the stores shipped with the server do not.

### Email lookups match any case in cleartext piiMode

- **Fixed: with `platform.piiMode: cleartext`, the lookups of the account holding an email find it
  in any case.** The username recovery (`GET /reg/{email}/username` and `/uid`), the core lookup
  (`GET /reg/cores?email=`) and the third-party sign-in's account matching found only the spelling
  as written: `USER@x` for an account holding `user@x` answered "unknown email", the core lookup
  answered as for a free address, and a sign-in whose identity provider gave `User@x` was refused
  (`no-account`). They now find the account in any case and without surrounding white space, as
  hashed mode does; the sign-in still links only an address the account proved, and only one the
  identity provider asserts as verified. When two accounts hold one address in two spellings (data
  written before the uniqueness of 2.0.0-rc.73), the one spelled as asked is answered, and none
  when neither is. `bin/reconcile-user-cores.js --emails` no longer reports as missing, nor claims a second row
  for, an account whose own row spells its address in another case than its stored email.

### OAuth CORS

- **Fixed: the OAuth endpoints (`/oauth2/*`) and the discovery documents (`/.well-known/*`) answer
  CORS with their own policy only:** any origin, no credentials, `POST, GET, OPTIONS`,
  `Content-Type, Authorization, DPoP`; a preflight answers `204` (cached an hour). The API's CORS
  answered their preflights (the request's origin echoed, `200`) and added
  `Access-Control-Allow-Credentials: true` next to `Access-Control-Allow-Origin: *` on their answers
  (browsers refused that pair for a credentialed call anyway). The consent screen's
  `POST /oauth2/authorize/{offer,accept,refuse}` follow the same policy.
  `Access-Control-Expose-Headers: API-Version` is no longer sent on this surface. The other routes
  keep the API's CORS (origin echoed, credentials allowed).

## 2.0.0-rc.73 - 2026-11-05

> **Upgrade advice for operators.** No BREAKING API change. Two new configuration keys, both off by
> default: `adapterRoutes` (`{}`: a sidecar served under `/adapter/<name>/`, see
> `docs/adapter-routes.md`) and `oauth.audienceBoundSessions` (`false`). **A later release is planned
> to default `oauth.audienceBoundSessions` to `true`:** on a core where registry clients authorize for a
> resource server that does not exchange tokens yet, set it to `false` explicitly now. The boot
> stops on a value of `oauth.audienceBoundSessions` other than `true` / `false`, and on a core with
> adapter routes while an account named `adapter` exists (`adapter` is now a reserved username; in
> dnsLess mode a hosted site named `adapter` is refused): run `node bin/check-config.js` on the new
> code before switching. Token exchange is advertised only once its URN is added to
> `oauth.grantTypesSupported`. No schema migration, so `migrations.autoRunOnStart: false` needs no
> step; with the PostgreSQL platform engine the core creates the index `platform_kv_key_c` at its
> first boot. On a platform with the embedded DNS, `bin/check-config.js` and the boot log now check
> the `oauth.issuer` host (boot warnings only; check-config reports an issuer that is not an
> absolute http(s) URL, or whose label the core serves otherwise, as a problem), and the issuer's
> label is refused as a new username. After deploying, on a cleartext platform
> (`platform.piiMode: cleartext`): run `node bin/reconcile-user-cores.js --emails --dry-run` on
> each core and resolve the pairs it lists before the next auto-deletion sweep (see the first entry
> below). A `bin/backup.js --restore --verify-integrity` rollback run by an earlier release left
> the accounts it created in place without their data, their name and address still taken: delete
> such an account (`DELETE /users/<name>` with the admin key) or restore it again.

### Email uniqueness in cleartext piiMode; backup restore follow-ups; values holding `/`

- **Fixed: with `platform.piiMode: cleartext`, an email is unique in any case.** The platform keys
  an email row by the address as written in that mode, so registration, the email availability
  check (`GET /reg/{email}/check_email`), the registration email challenge, an email change, adding
  an email (`account.update` `emails.add`, and its resend) and the `/system` reservations accepted an
  address another account held under another spelling (`User@x` next to `user@x`); adding one minted
  and mailed a verification link to that other account's inbox, the challenge a code. They now answer
  it as taken in any case and with surrounding white space (`item-already-exists`, as for the same
  spelling), as hashed mode already did, and mail nothing to it. The check that sends no password
  reset, MFA-change or auto-deletion notice to an address another account holds now finds every
  spelling, where it looked at three (the stored one, its lowercase and its trimmed lowercase form):
  a reset mail could reach the holder of `USER@x` for an account that stores `User@x`. Accounts that
  already share an address up to case get none of these mails until one of them changes its email;
  `bin/reconcile-user-cores.js --emails --dry-run` lists them and, in cleartext mode, names the other
  holder and its spelling. Nothing is migrated. Hashed mode (the default, `piiMode: hashed`) is
  unchanged.
- **Fixed: a `bin/backup.js --restore --verify-integrity` rollback no longer leaves an account the
  restore created.** The rollback cleared the account's data but left its index entry, its platform
  rows (its email reserved) and its routing row: the name and the address stayed taken by an account
  with no data. An account the restore created is now removed as its deletion removes it; a value
  another account holds is not touched, and on a multi-core platform a name routed to another core
  keeps its rows. An account that existed on the core before the restore (`--overwrite`) is NOT
  removed: as before, it is left emptied (the restore cleared its data before verifying it) and keeps
  its name, addresses, aliases, platform rows and routing; the restore says so loudly and tells the
  operator to restore it from a backup of its own. A rollback that fails is reported as incomplete
  (no longer "Rollback complete"), with the commands to finish it.
- **Fixed: a single-account backup carries the account's SSO bindings** (a new file of the
  account, `sso-bindings.jsonl`), and a `--user` restore of it links them again; a binding another
  account holds now stays with it (counted with the unique values not restored). Before, the
  bindings were only in the platform rows of a whole backup. Backups written before carry none. Like
  the platform rows of a whole backup, the bindings are in the storage form of the platform that
  wrote them: in hashed mode, restored on a platform with another `piiHmacKey` (or after a key
  rotation) they are rows no sign-in matches.
- **Fixed: a unique platform value holding `/` was cut at its first `/` when read back.** An email
  local part (`a/b@x`) or an identity provider subject (`https://idp/u/1`): the account deletion
  removed the row of the cut value and left the real one (the address or the subject stayed taken),
  and backups exported the cut value. Both platform engines now read the value whole (a v1 backup's
  raw rows too).

> **Upgrade advice for operators (cleartext platforms, `platform.piiMode: cleartext`).** After
> deploying, run `node bin/reconcile-user-cores.js --emails --dry-run` on each core: it lists the
> accounts whose address another account holds, now in any case, and names that other holder. Two
> accounts listed against each other registered one address in two cases: change the email of one of
> them. Until then neither gets a password-reset, MFA or auto-deletion mail, and the auto-deletion
> sweep treats each as an account without an address (`no-email`): it can be deleted without any
> notice reaching its holder, so resolve such pairs before the next sweep. Hashed platforms need no
> step.

### Adapter routes: a sidecar served under `/adapter/<name>/`

- **Added: adapter routes (`adapterRoutes`).** A configured sidecar on the same host (a resource
  server for this core's accounts) is served under `/adapter/<name>/` and the route's optional
  `/.well-known/<label>/adapter/<name>/` prefixes, on every host the core serves and in both
  topologies, without an nginx in front. Every method, the body and every header except the
  hop-by-hop ones are forwarded, streamed both ways (`Authorization`, `Cookie`, preflight `OPTIONS`
  included, TRACE refused with 405; `Host` kept; `X-Forwarded-For` / `-Proto` / `-Host` set by the core); the answer comes
  back unchanged (`WWW-Authenticate`, `Set-Cookie`, `Access-Control-*` included), with no header
  added by the core. **The core authenticates nothing on those paths** (no CORS, audit or rate limit
  either): the sidecar must. Per route: `upstream` (an origin), `paths`, `maxBodyBytes` (default
  1 MiB, 413 past it, before `100 Continue` for a declared length) and `idleTimeoutMs` (default 60 s,
  at most 24 h, 504). Encoded separators in the path and a `Transfer-Encoding` other than `chunked`
  answer 400, an unreachable sidecar 502. The upstream cannot be this core's own listener. WebSocket
  upgrades are not forwarded. See `docs/adapter-routes.md`.
- **Changed: `adapter` is a reserved username** on every core (registration and rename refuse it,
  as do hosted-site names in dnsLess); a core with adapter routes refuses to boot while an account
  named `adapter` exists. A backup that names an account `adapter` is refused at restore (reserved
  username; `--skip-conflicts` does not bypass it): rename it on the source platform first.

### OAuth: token exchange (RFC 8693) for resource servers

- **Added: OAuth 2.0 Token Exchange (RFC 8693) for registry clients registered `--can-exchange`.**
  A resource server in front of a core (an agent gateway, an API facade) posts to `/oauth2/token`
  `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, the access token a user's client
  sent it as `subject_token` and `subject_token_type=urn:ietf:params:oauth:token-type:access_token`,
  with its client authentication (HTTP Basic, `client_secret_post` or `private_key_jwt`). The
  subject token must have been issued for one of the resource server's audiences. The answer:
  `access_token`, `issued_token_type`, `token_type: Bearer`, `expires_in`, `scope` and `api_base`
  (the account's API base URL; the alias for a pseudonymous grant), no refresh token. The derived
  token is a session of the user's grant for the resource server: the subject session's permissions,
  at most its lifetime and the resource server's own access-token lifetime; a repeated exchange of
  the same subject token answers the same token while it lives (an expired one is replaced by a new
  token, never revived). Deleting or revoking the subject session ends it at
  once, a narrowed grant narrows it, a refresh of the client does not end it (it lives out its own
  expiry). `resource` / `audience` are optional (this server if given); `scope` (`invalid_scope`)
  and actor tokens (`invalid_request`) are refused. Errors: `invalid_client` (401),
  `unauthorized_client` (not registered for it, suspended, under review), `invalid_target` (the
  subject token was issued for another resource), `invalid_grant` for any unusable subject token
  (a deliberate departure from RFC 8693 § 2.2.2, which says `invalid_request`), `421 wrong_core` with
  `coreUrl` when the subject session lives on another core. Advertise the grant by adding its URN
  to `oauth.grantTypesSupported`. See `docs/oauth2.md` § 1e.
- **Added: introspection of a derived token** answers `client_id` = the client whose token was
  exchanged and `act: { "client_id": "<resource server>" }`, no `aud`; it is active only while both
  clients are available. Extensions: hooks get `ctx.grantType: 'token-exchange'` and `ctx.actor`
  (optional context field); in the new contexts only, `api_base` and `issued_token_type` are reserved
  in the exchange's response and `act` in a derived token's introspection. The existing grants'
  hooks are unchanged (no `apiVersion` change).
- **Changed: a session a registry client's authorization naming a resource server (`aud` /
  `resource`) mints records it** (`clientData.oauth.audience`, server-owned, visible in
  `accesses.get`; not on an app-account client's sessions, which have no exchange path). With the
  new per-core setting `oauth.audienceBoundSessions: true` (or the string `"true"`; a value that is
  neither `true` nor `false` stops the boot), the data API refuses such a token
  (`403 invalid-access-token`, `WWW-Authenticate: Bearer error="invalid_token"`): it is meant to be
  exchanged by that resource server. Default `false` in this release; **a later release is planned to
  default it to `true`**: set it explicitly to `false` on a core whose resource servers do not exchange yet.
  Sessions minted before this release, and sessions issued for no resource server, are never
  refused. The core warns at boot while a client is registered `--can-exchange` and the setting is off.
- **Added: `bin/oauth-client.js` `--can-exchange`** on `create-registry` and `update` (`false`
  withdraws it; a confidential client with an audience list only; a vetted change). `show` prints it.
- **Added: audit events `oauth.token.exchanged` and `oauth.token.exchange_refused`.**

### CMC: a single-use link is consumed before its invite reads accepted

- **Fixed: an answer sent on the same single-use link right after its invite turned `accepted`
  could still get through.** The requester's core marked the invite trigger `accepted` (and notified
  it) before it marked the capability consumed, with the inbox mirror and the back-channel delivery to
  the accepter's core in between. A refusal or a second accept sent through the same link in that
  window met an open capability and passed the single-use check (a refusal was recorded as completed
  on the answering side) instead of failing with `cmc-capability-consumed`. The capability is now
  consumed first, so an answer made after the invite reads `accepted` meets the consumed link and
  fails with `cmc-capability-consumed`. Open-link invites are unchanged.

### OAuth: the issuer host on a platform with the embedded DNS

- **Fixed: the OAuth endpoints answer 404 on a vanity issuer host of a DNS-topology core.** With
  `dnsLess.isActive: false`, the username-in-host rewriter read the first label of an issuer host
  such as `auth-eu.<dns.domain>` as a username and turned `/oauth2/*` and
  `/.well-known/oauth-authorization-server` into `/auth-eu/oauth2/...`, unless the label was also a
  `dns.staticEntries` key. `/oauth2/*` and `/.well-known/*` are now root-only on every host the core
  answers, so the OAuth surface works on any issuer host the core receives (a user host such as
  `alice.<dns.domain>/oauth2/...` answers the platform's endpoints too; the discovery document always
  names the configured issuer).
- **Fixed: the third-party sign-in routes (`/auth/sso/*`) and the account creation and deletion
  routes (`POST /users`, `DELETE /users/:username`) answered 404 on such a host** for the same reason.
  They are root-only on every host too. A user's own routes (`/auth/login` on `alice.<dns.domain>`)
  are unchanged.
- **Changed: the label of `oauth.issuer` is refused as a username** when the issuer host is
  `<label>.<dns.domain>` (registration and `check_username`), like a core id or a static entry.
- **Changed: a runtime DNS record name (`/reg/records`, `bin/dns-records.js`) is skipped by the
  api-server's username rewriter like a `dns.staticEntries` key**: `<record>.<dns.domain>/<user>/...`
  is served as on the core's own host instead of `/<record>/<user>/...`. The api-server re-reads the
  names every 30 s, and at once after a `/reg/records` change on the same core. The HFS and previews
  workers still skip the configured names only.
- **Added: `bin/check-config.js` and the boot log check the `oauth.issuer` host** when `dns.domain`
  is set: a warning for an issuer outside `dns.domain` on a core that terminates TLS itself (its
  certificate covers `*.<dns.domain>` only), a warning for a name under `dns.domain` that the
  configuration does not make resolve (neither the core id nor a `dns.staticEntries` key: add one, or
  a runtime record), and a problem for a label the core serves otherwise (`reg`, `access`, `mfa`,
  `lsc`, a hosted site) or an `oauth.issuer` that is not an absolute http(s) URL. The boot never
  refuses on these. See `docs/oauth2.md` "`issuer` (optional)".

## 2.0.0-rc.72 - 2026-11-04

> **Upgrade advice for operators.** BREAKING for API clients: `POST /{username}/mfa/activate` now
> answers `200` with its body instead of a `302` without `Location`: an app that checks for `302`
> must accept `200` (see the first entry below; tell the developers of apps on your platform). No
> new configuration key and no schema migration in this release, so `migrations.autoRunOnStart:
> false` needs no step (a core upgraded from a release before 2.0.0-rc.70 still needs that
> release's `accesses.last_login` migration: `node bin/migrate.js up` before switching when
> `autoRunOnStart` is false). After deploying: (1) where accounts were restored with
> `bin/backup.js --restore --user` by an earlier release, run `node bin/reconcile-user-cores.js
> --emails --dry-run` on each core, then without `--dry-run`: it claims their missing email rows and
> lists the accounts whose email another account holds (change those accounts' email; their
> password-reset mails are no longer sent to that address); on a multi-core platform
> `bin/reconcile-user-cores.js` also writes the missing routing rows of accounts restored earlier;
> (2) look for erasure records of accounts that exist (restored accounts) and for CMC retry records
> left by past erasures with the queries in the "Backup restore" and "CMC" entries below; (3)
> `bin/oauth-client.js update --launch-type` on an active registry client now moves it to `review`
> unless the command carries `--approve`, and a client whose launch type was removed in an earlier
> release keeps the grants given before until `purge-grants <clientId> --yes` is run on each core;
> (4) a SQLite audit file of an earlier release lists its access / action stream ids once, at its
> first open (an INFO line when that takes more than a second).

### BREAKING: `POST /{username}/mfa/activate` answers 200

- **`mfa/activate` now answers `200 OK`** with the same body (`mfaToken`, and for `totp` also
  `method`, `otpauthUri` and `secret`). It answered `302 Found` with no `Location` header, inherited from the v1
  MFA service: an HTTP client that follows redirects or treats a 3xx as an error could not read the
  answer. A client that checks for `302` must accept `200`; a client that only reads the body is not
  affected. `auth/login` on an account with MFA already answers `200` with an `mfaToken` (the reference
  said `302`; corrected).

### OAuth registry clients: a change of launch types is vetted

- **Fixed: `bin/oauth-client.js update <clientId> --launch-type ...` on an active registry client
  did not move it to `review`.** The core does not act on the launch types, but an extension may
  grant on them (a write capability for one launch type, for example), so a change gave the client
  what it grants without an approval. A change of `--launch-type` is now a vetted change like a
  change of scope or audiences: the client is refused until `update <clientId> --approve`, or the
  change carries `--approve`.
- **`update` says when it narrows what the client may be granted** (a scope token, audience,
  feature or launch type removed, `--any-audience` withdrawn): the grants given before keep the
  permissions and audience stored for them until they end. It prints the step that ends them,
  `purge-grants <clientId> --yes`, to run on each core. A client whose launch type was removed in an
  earlier release still holds those grants: run `purge-grants` for it. An extension reads the
  client's current row at every refresh and introspection, so what it adds on a launch type follows
  the row from the next refresh.
- **Fixed: a registry client whose grant types no longer list `refresh_token` could still refresh
  the chains issued before.** Such a refresh is now refused (`unauthorized_client`, the token is not
  used up), as with `--offline-access false`. App-account clients are not concerned (their refresh
  tokens do not depend on their grant types).

### SQLite audit and events: faster export pages on large files

- **Fixed: every `events.get` naming the audit streams `:_audit:accesses` / `:_audit:actions` listed
  their child streams from the full-text index, at a cost growing with the size of the audit log**
  (about 45 ms warm and 130 ms cold per page on a 2M-row log, more on a larger one; an account export
  pays it on every page). The list is now kept in the audit file itself: built once, when a file of an
  earlier release is first opened (one listing, about the cost of one page before), then kept up as
  rows are written. Measured through the API on 300k rows: 24 ms → 12 ms per 1,000-event page.
- **Fixed: on the SQLite engine and the SQLite audit store, `events.get` with a `modifiedSince` that
  few events meet (up to 20,000) read the whole time index on every page whose time range held none of
  them** (an incremental export: 5.4 s per page on a 2M-row file read cold). Such a page now answers
  in about a millisecond. Above 20,000 events modified since the bound, pages read as before. Same
  results, same order.

### Store streams carry the properties the stream schema requires

- **Fixed: streams of a data store other than the local one could lack `created`, `createdBy`,
  `modified` and `modifiedBy`** (the audit store's `accesses` / `actions` streams and their
  `access-…` / `action-…` children, read with `streams.get` and `parentId`), so a client validating
  `streams.get` against the published stream schema rejected them. Missing values are now filled
  with the data store defaults (`created` / `modified` `10000000.00000001`, `createdBy` /
  `modifiedBy` `'unknown'`), as already done for the account streams.

### CMC: a member's display name is kept on the membership

- **Fixed: the `displayName` a member gives when asking to join a group (`requesterMeta.displayName`)
  was dropped at the accept.** The membership access minted on the group account now carries it on
  `clientData.cmc.counterparty.displayName` (absent when the request had none), so the group reads its
  members' names from `accesses.get`. The name is the requester's own text: control and
  direction-override characters are removed, spaces trimmed, and it is cut at 200 characters.
  Memberships accepted earlier keep no name.

### Backup restore: a restored account is no longer erased again

- **Fixed: restoring an account that still had an erasure record kept that record.** Such a record
  stays when an erasure stopped at a step (it waits to be completed) or when its removal failed after
  the last step. After a restore of that account with `bin/backup.js --restore`, the auto-deletion
  sweep (which completes unfinished erasures, also with `account.autoDeletion.enabled: false`)
  completed the erasure on the restored account: for an erasure that had stopped half way, the
  account and the data just restored were erased again. Until then, its CMC background work
  (consent exchanges) was refused as for an account being erased. A restore now withdraws the erasure
  record of each account it restores, before writing its data, and logs a warning naming the
  withdrawn erasure (start, trigger, steps done). The restore report lists the withdrawn erasures
  ("Unfinished erasures withdrawn") and the "Restore complete" log line counts them. The records of
  accounts the restore does not restore are kept and their erasures are completed as before.
- **A restore that fails after withdrawing an erasure puts it back** (an unreadable backup, a failed
  import, a later account failing in a whole-backup restore, or an account rolled back by
  `--verify-integrity`): the record returns with every step to run again and its former last
  update, and an error line names it. The account is left partly restored; the next sweep pass
  (within `account.autoDeletion.sweepIntervalMs`, 6 hours by default, the first pass 10 minutes
  after a start; sooner when a pass is due) completes the erasure, unless you run the restore again
  first (it is not refused as a running erasure). In a whole-backup restore, an account restored
  before the failure keeps its withdrawal: it is restored and is not erased (named in an error
  line); only the account whose restore failed gets its record back. A restore killed before it can
  report (process killed, out of memory, power loss) leaves the record withdrawn: run it again, or
  erase the account.
- **A restore without `--overwrite` of an account that still exists on this core is refused before
  its erasure record is touched** (as before, nothing is restored for it; its erasure is still
  completed).
- **An erasure running at that moment refuses the restore** (its record was updated less than 15
  minutes ago). With `--user`: nothing is restored. A whole-backup restore checks every account it
  would restore first and refuses the whole run when one has a running erasure: nothing is restored,
  no record is withdrawn. Restore once that erasure has ended.
- **The sweep no longer starts an erasure when the record it listed is gone, or taken over, at the
  account's turn** (a restore meanwhile): it logs "nothing erased" at warn, counted neither
  completed nor failed, and leaves the account.
- **An erasure whose record was withdrawn or taken over while it ran** (a process frozen past the
  15 minutes after which a stopped erasure is taken over) now stops at its next step instead of
  writing the record back and erasing on.
- **A restore onto another core than the one holding a stopped erasure of the same account is
  refused on a multi-core platform** (see the next section): until that erasure has removed the
  account, the platform routes its username to that core. The record is per core and the restore
  only sees its own: complete the erasure on the core that holds it first (its next sweep pass,
  after 15 minutes), then restore on the other core. Do not delete that record by hand: the account
  would stay indexed on the first core with no erasure left to remove it.
- Accounts restored before this fix and still holding a record: on PostgreSQL,
  `SELECT user_id, username, started_at, done_steps FROM account_erasures WHERE user_id IN (SELECT user_id FROM users_index);`
  lists the records of accounts that exist. On SQLite the records are in `account-erasures.db`,
  next to the users index `user-index.db`: in `sqlite3 account-erasures.db`, run
  `ATTACH DATABASE 'user-index.db' AS idx;` then
  `SELECT user_id, username, started_at, done_steps FROM account_erasures WHERE user_id IN (SELECT userId FROM idx.id4name);`.
  A record whose `done_steps`
  includes `deleteUser` belongs to a restored account (that step removed the index entry); any other
  is either an erasure that stopped and is still to be completed, or a restored account. Deleting
  the row of a restored account keeps it.

### Backup restore: an account routed to another core is not restored here

- **Fixed: on a multi-core platform, `bin/backup.js --restore` restored an account whatever core the
  platform routes its username to.** An account living on another core (or whose erasure there had
  not completed) was then held by two cores, and the other core's deletion or erasure of it removed
  the platform rows (routing, email and other unique values) of the copy restored here, which became
  unreachable. The restore now reads the routing of each account before writing anything. With
  `--user`, an account routed to another core is refused, also with `--overwrite`: nothing is
  restored. A whole-backup restore treats it as a conflict: the whole run is refused ("Restore
  aborted: N conflict(s): ...", nothing restored), or with `--skip-conflicts` the account is skipped
  (listed under "Conflicts" and "Skipped") and the others are restored; nothing is written for a
  skipped account, its platform rows included. The message names the other core. Restore the
  account on that core; to bring it to this core, back it up there first, then delete it there (or
  let its erasure there complete), which frees its name, then restore that backup here. If that
  core is gone for good, restore on a replacement core that takes its core id, or first move every
  account of that core to this one with the admin route `/reg/admin/servers/<that core>/rename/<this
  core>` (it re-points all the routing rows of that core, not one account's).
  A single core is not concerned; a restore run on a single core warns when the platform store
  lists other available cores (a member of a multi-core platform run with a single-core config).
- **A restored account is routed to this core.** The restore writes the platform row routing the
  account's name to this core, before its data: on a multi-core platform an atomic claim, on a
  single core as registration writes it. A core that took the name between the check and the claim
  fails that account's restore, nothing written for it; in a whole-backup restore that failure ends
  the run: the accounts restored before it are kept, but no platform rows, external ids or aliases
  are written for any account (restore again once the conflict is resolved). Before, a restored
  account had no such row: on a multi-core platform it was not reached through the embedded DNS or
  from the other cores, and its name read as free to register on the other cores. For accounts
  restored earlier, `bin/reconcile-user-cores.js` on their core writes the missing rows.
- **Fixed: a whole-backup restore wrote over the unique values (emails, SSO bindings) that other
  accounts hold now.** The platform rows of the backup were written as they were: a value that changed
  hands since the backup (an email the backed-up account gave up and another account took) went back
  to the restored account, and the lookups by that value (the core of an account by email, SSO account
  linking) then answered the restored account. A value another account holds now stays with it; the
  restore logs the fields and the restored accounts concerned at warn and the report counts them
  ("Unique values of the platform rows: N held by another account (not restored)").
- **Fixed: a whole-backup restore wrote the platform rows of accounts it does not restore.** A whole
  backup carries the platform rows of every account of the platform (every core's): they were all
  written back with the backup's values, the skipped accounts' included. Only the rows of the
  accounts restored are written now; the others keep their current rows.
- **Fixed: a `--user` restore wrote no platform rows for the account** other than its routing row
  (none of its email and other unique values, nor its indexed values): its email was not reserved
  platform-wide, the lookups by email did not find it and another account could register it. A
  `--user` restore now writes the account's own rows, with the same protection as a whole-backup
  restore (a unique value another account holds now stays with it, counted in the report). From a
  whole backup, they are the account's rows of the backup (the other accounts' rows are neither
  written nor checked). A backup made with `--output --user` carries no platform rows: the rows are
  then the ones registration writes, built from the account as restored (its indexed account
  fields, its email, and the addresses its email list holds as verified; no SSO binding, which
  only the platform rows of a whole backup carry). The same applies to a whole-backup restore for
  an account the backup holds no platform rows of. From a whole backup, a `--user` restore now
  also writes the external-id namespace rows the backup carries (absent ones only; a namespace
  kept with another salt is listed in the report) and the account's register server mapping of a
  v1 backup; a mapping never routes an account restored here to another core (it is skipped with a
  warning when the platform's single available core is another one).
- **Accounts restored with `--user` by an earlier release have no email row.** Their email is not
  reserved: another account can register that address (registration does not prove an address by
  default), and from this release the password reset and notices of the restored account are then
  not mailed to it (next section). List and repair them on each core with
  `node bin/reconcile-user-cores.js --emails --dry-run`, then without `--dry-run`: it claims the
  missing email row for each of the core's accounts (never over another account) and lists the
  accounts whose email another account holds (change those accounts' email). Restoring the account
  again with `--user --overwrite` from its backup also writes the row.
- **A restored account whose email another account holds now is listed** in the report ("Email held
  by another account (password reset does not send to it until the account's email is changed)"),
  with a warning naming the account. The address changed hands since the backup: the restored
  account keeps it as its stored email, but no password-reset mail goes to it (next section). Change
  the account's email.
- **Fixed: on a multi-core platform, deleting or erasing an account removed the platform rows of its
  username even when the platform routes that name to another core.** That core's account of the
  name (taken there after an earlier attempt of the deletion freed it, or restored there) lost its
  routing row, its email and other unique values, and its indexed values. A name routed to another
  core now keeps them: this core's data of the account is deleted, and a warning names the other
  core.

### Password reset and notices: no mail to an address another account holds

- **Fixed: a password reset sent its mail to the account's stored email even when the platform
  reserves that address for another account.** This happens when the address changed hands after
  the account stored it (an account restored from a backup older than the change): the address's
  current holder received a reset link for the account and could take it over. The reset now looks
  the address up in the platform rows first: held by another account, no mail is sent, the caller
  gets the same status and body as when it is sent (it answers sooner, without the delivery round
  trip, and it answers success where a send would have failed on a mail server down), and a warning
  names the account (not the address). Absent or held by the account itself, the mail is sent as
  before. In cleartext mode (`platform.piiMode`, the default) the rows are keyed by the address as
  written, so `User@example.com` and `user@example.com` are two rows: another account holding the
  address in one of three spellings (as written, trimmed and lowercased, lowercased) counts as
  holding it; another mixed-case spelling (`USER@example.com`) is not seen. The lookup goes
  through the platform store, so it is the same on every core of a multi-core platform; when the
  platform store cannot be read, the request fails instead of sending.
- **Trade-off: the row's holder is trusted, whether or not it proved the address.** Registration
  does not prove an address by default (`account.emailVerification.requireAtRegistration: false`):
  anyone who registers an address an account stores without holding its row (see the restore
  section above for how that happens) stops the reset mails of that account. A reset link sent to
  the wrong person is worse than none: the account's owner signs in and changes the email, or the
  operator does; `bin/reconcile-user-cores.js --emails` lists these accounts.
- **The MFA-change notice and the account auto-deletion notices follow the same rule**: not sent to
  the account's address when another account holds it (a warning names the account). For account
  auto-deletion such an account counts as one without an address: `account.getAutoDeletion` answers
  `mail: "no-email"`, setting a schedule needs `acknowledgeNoReminders`, an operator preset does
  not apply to it, and a schedule set before is blocked (`no-email`) until the account's email is
  changed or the holder acknowledges. A mail to the account's own address that is not sent this
  way is never recorded as given (it is tried again at each pass). Mails to an address the account
  is proving (verification, registration challenge) are unchanged.

### CMC: nothing is written for an account erased while a consent operation runs

- **Fixed: an account erased while one of its CMC operations was still running could leave a record
  behind.** An accept or a refuse reads the requester's offer for up to 15 seconds after its `201`;
  when the account was erased during that read, the plugin wrote afterwards for the erased account a
  retry record holding the trigger's content, the requester's invite URL with its token included. The
  record was invisible through the API, never processed and never removed. On PostgreSQL it is an
  `events` row; on SQLite with `audit.onUserDelete: keep` it re-created an events database in the
  user directory the erasure kept for the audit. The work that runs after a request (dispatch of a trigger, retry loop, member sweep, the
  follow-ups of `accesses.update`, `accesses.delete`, a delegation detach and a stream deletion) now
  writes nothing for an account that no longer exists or whose erasure has started: the write is
  dropped and logged (operation, record id, never its content). A grant that cannot be stored is not
  announced to the requester. Known residue on SQLite with `audit.onUserDelete: keep`: the reads such
  late work still makes can re-open empty databases (no row) in the kept directory. A revoke notice that the requester could not take and that the erased account's own queue now refuses
  goes to the core's deletion outbox, like the notices of the erasure itself.
- **An erasure that stopped half way now pauses the account's CMC background work.** While an erasure
  record exists for an account that still exists (an erasure under way, or one that failed at a step
  and waits to be completed), its CMC background writes are refused and the retry loop and member
  ledger pass skip it. For such an account the API is unchanged but its consent operations stop
  progressing (an accept stays `delivered`, nothing is delivered to the counterparty) until the
  erasure is completed; the first refusal per account is logged at warn ("an erasure of this account
  has started and is not finished"). For every other live account nothing changes, neither in the API
  nor in what a counterparty receives.
- **Records left by earlier erasures are not removed by this fix** (no automatic purge, no migration:
  a damaged or partially restored users index would make one delete live data). On PostgreSQL an
  operator finds them with
  `SELECT user_id, id FROM events WHERE type = 'cmc-internal/retry-cmc' AND user_id NOT IN (SELECT user_id FROM users_index) AND user_id NOT IN (SELECT user_id FROM account_erasures);`
  and may delete those rows. Each holds a requester's invite URL with its token (the requester can
  also invalidate the invite). On SQLite with `audit.onUserDelete: keep`, the files of an erased
  account's directory other than its `audit-*` files are leftovers (an events database holding such a
  record, or empty databases) and may be removed.

### CMC: the chat stream of an ended relationship can be deleted

- **Fixed: `streams.delete` on a `…:chats:<slug>` or `…:collectors:<slug>` stream once its
  relationship has ended** (open-pryv.io#166). A revoke, from either side, leaves the chat and
  collector streams and their events in place; deleting them answered `400 invalid-operation`
  (`cmc-reserved-stream-undeletable`) for every token, so the former counterparty's slug and messages
  could never be erased. They may now be deleted (trash, then delete, with `mergeEventsWithParent:
  false`), or trashed with `streams.update`, by a token that may manage them once no relationship
  access serves their scope and counterparty; an expired relationship access still counts, delete it
  first. The collector stream also holds the owner's own alerts, scope requests and, when posted there,
  the revoke record: deleting it erases those too. A stream trashed this way is restored if the same
  peer accepts again under the same scope. Unchanged: while the relationship lasts they stay
  undeletable, `mergeEventsWithParent: true` is refused (it would move the messages into the plugin's
  `chats` / `collectors` parent), and the parents themselves stay reserved.

## 2.0.0-rc.71 - 2026-11-03

> **Upgrade advice for operators.** Before deploying: (1) if any registry OAuth client has a
> `logoUri`, set `oauth:logoHosts` on every core BEFORE switching to 2.0.0-rc.71 (the hosts of those
> logos, identical on every core): without it no logo is served and `--logo-uri` is refused;
> (2) remove `oauth:requireAppAccountMfa` from the configuration: it was never enforced and a core
> where it is still set logs a warning at boot. After deploying: (3) a change of a vetted field made
> with `bin/oauth-client.js update` (redirect URIs, scope, keys, auth method, assertion algorithms,
> grant types, audiences, features, introspection role, lifetimes) now moves an active registry
> client to `review` unless the same command carries `--approve`, and a client under review or
> suspended is now also refused by the data API (within `oauth:clientRevokeCheckSeconds`): add
> `--approve` to the updates you make on vetted clients; (4) after a `revoke`, or a `suspend` whose
> users' grants should go too, run `node bin/oauth-client.js purge-grants <clientId> --yes` on each
> core (the CLI prints it as the next step); (5) check the boot log for registry clients whose
> registered scope breaks the new offer bounds (256 KiB, entry groups): such a client is refused on
> every request. No schema migration in this release, so `migrations.autoRunOnStart: false` needs no
> step; a core upgraded from a release before 2.0.0-rc.70 still needs that release's
> `accesses.last_login` migration (`node bin/migrate.js up` before switching when `autoRunOnStart` is
> false). See "BREAKING" in the entries below.

### OAuth: grouped consent entries

- **Added: `offer.entryGroups` on `POST /oauth2/authorize/offer` for registry clients** (signed-out and
  composed answers), when the operator's OAuth extension emits it: an ordered array of `{ key, label,
  entries }` grouping the consent screen's entries for display (`label` a localised text, `entries`
  entry keys). Display only: it is part of the offer's digest and of `shownDigest`, a group may name
  entries outside the offer, an entry no group names is shown ungrouped, and
  `/oauth2/authorize/accept` still takes a flat `grantedPermissions`. A consent UI that ignores it
  shows the flat list as before. The signed-out answer stays the request as parsed (never composed
  with the user's grant); only the signed-in answer is the composed screen.
- **Entry keys may be level-less** in `offer.entryLabels` and `offer.entryGroups`: `s|<streamId>` and
  `f|<feature>` beside `s|<streamId>|<level>` and `f|<feature>|<setting>`; a consent UI looks up the
  exact key first, then the level-less one.
- **New bounds on a registry client's offer:** at most 256 KiB of JSON for the whole offer (labels and
  texts included; `entryLabels` had no bound), and for `entryGroups` at most 64 groups, 1000 entry keys,
  unique group keys of at most 64 characters, labels of at most 16 languages of 200 characters, entry
  keys of at most 300 characters, no entry key in two groups. An offer breaking them answers
  `invalid_scope` ("scope could not be parsed"), the detail logged on the server. **Upgrade note:**
  the bounds hold on every parse of the extension's grammar, the client's registered scope included:
  a registered scope whose parsed offer breaks them (for instance over 256 KiB with full label sets)
  refuses every request of that client, and the boot check warns about it. On the echo's parse a
  failure comes after the consent: the code exchange, a refresh and an introspection answer
  `server_error`. An extension should emit no labels, groups or texts for the registered scope (never
  shown) and measure that offer first.

### OAuth registry clients: vetting status, profile, grant purge

- **BREAKING (operators who change a registry client with `bin/oauth-client.js update`): a change of
  where its codes and tokens land, how it authenticates, what it reaches or for how long moves an
  active client to the new status `review`, unless the same command carries `--approve`.** The
  vetted fields: redirect URIs (`--redirect-uri`), scope (`--scope`), key set (`--jwks-file`,
  `--jwks-json`, `--jwks-uri`), auth method (`--auth-method`), assertion algorithms
  (`--signing-alg`), grant types (`--grant-type`), audiences (`--audience`, `--any-audience`),
  allowed features (`--allow-feature`), the introspection role (`--can-introspect`), the lifetimes
  (`--access-token-ttl`, `--refresh-token-ttl`, `--refresh-token-absolute-ttl`) and
  `--offline-access`; in any direction (a narrowing too), compared as stored (the same tokens in
  another order are a change). Not vetted: `--subject-type` (its own `--yes`), the display and
  contact fields, `--region`, `--max-entries`. A client under review is refused like a suspended
  one: **`/oauth2/authorize` answers an HTML 400 and redirects nowhere** (the redirect URIs on file
  may be the change awaiting approval; a suspended client gets the same), `/oauth2/authorize/offer`
  and `/accept` answer 403 `access_denied`, `/oauth2/token` answers 400 `unauthorized_client` for
  every grant (a refresh token is not used up: the app retries once approved), introspection answers
  `active: false` for its tokens and refuses it as a caller, and **the data API refuses its live
  access tokens** (403 `invalid-access-token`, "The application access is under review" /
  "is suspended") within `oauth:clientRevokeCheckSeconds` (default 30 s), as for a revoke. The
  sessions are not ended: they work again once the client is active. `update <clientId> --approve`
  approves; `resume` does not. A change made while the client is suspended is recorded and the
  status kept; `resume` then refuses until `update <clientId> --approve` approves it (the client
  staying suspended). An `--approve` is an update like any other: every write rule applies. Every
  status change (`suspend`, `resume`, the move to `review`, an approval) is appended to the row's
  `statusLog` (time, the OS user the CLI ran as, from, to, reason, the fields that changed; the last
  50), printed by `show` and never handed to the OAuth extension. It is a trail, not an identity
  record. App-account clients have no review step. A `jwks_uri` client's published key set can
  change without any update: the review step does not see it.
- **BREAKING (operators with client logos): set `oauth:logoHosts` on every core BEFORE the
  upgrade** (the hosts your `logoUri` values are on, identical everywhere), else no logo is served
  and `--logo-uri` is refused. New setting `oauth:logoHosts` (list of `host`, or `host:port` for a
  port other than 443; an international name in its `xn--` form; default empty). `--logo-uri`
  (`create`, `create-registry`, `update`; `none` clears on update) must be an https URL without user
  information or fragment on one of those hosts. The consent offer serves `client.logoUri` only when
  it is https on a listed host. A malformed list, or an entry that can never match (`host:443`, a
  scheme, a path), is reported at boot. A registry row stored with a non-https logo has it removed
  (and printed) at its next `update` or `rotate-secret`.
- **The `client_credentials` grant refuses a suspended client** (400 `unauthorized_client`), as the
  other grants already did.
- **New registry profile fields** (`create-registry` and `update`; `none` clears): `--localized-name
  <lang>=<text>` (repeatable; `--name` stays the plain fallback, `clientName`), `--description <text>`
  or `--localized-description <lang>=<text>` (repeatable; no control nor direction-override
  characters), `--software-id <s>` (RFC 7591 `software_id`), `--max-entries <n>` (1 to 1000, default
  the platform bound 1000): the ceiling on the permission entries one authorization may request (a
  larger request answers `invalid_scope` at `/oauth2/authorize`) and on the grant a re-consent would
  leave (the request joined with the current grant: the signed-in `POST /oauth2/authorize/offer`
  answers 400 `invalid_scope` with `reason: 'grant-too-large'`). The platform bound now applies to
  that composed grant too. `POST /oauth2/authorize/accept` enforces the same ceiling, with or without
  `shownDigest`, so a consent UI that never calls the signed-in `/offer` cannot grow a grant past it
  by repeated consents: the same 400 `grant-too-large`, the grant left unchanged. `/accept` counts the
  grant's permissions once the consent is applied (replaced or joined), without its exclusion masks
  (level `none`, which never come from a consent: only from the account owner's own edits of the
  grant) and the client's default forbids. The per-client token lifetimes stay as they are
  (`--access-token-ttl` and the others, capped by the platform's). Both answers of `POST
  /oauth2/authorize/offer` (signed out and signed in) carry `client.name` and `client.description`,
  each a text or a map of texts by language code, operator-registered only; `clientName` stays the
  string fallback.
- **New `--region <key>`** (repeatable, any client kind; `none` clears): the regions of the
  platform's `hostings` hierarchy whose cores serve the client. A core of another region (its
  `core:hosting` in another region, or in none) refuses it at `/oauth2/authorize` (redirect
  `unauthorized_client`), the consent, `/oauth2/token` and introspection of its tokens (a resource
  server's own regions do not limit where it may introspect); a platform without a `hostings`
  hierarchy is the region `default`. The CLI refuses a region the platform does not declare.
  Absent: every region, as before.
- **New command `node bin/oauth-client.js purge-grants <clientId> --yes`**: on THIS core, deletes
  every grant of the client (its registry grants, and the consent grants its sessions are bound to,
  an app-account client's CMC data-grant included) with its sessions, the accesses they created,
  their aliases and refresh chains, then every other access minted for the client (a
  `client_credentials` token) with its chain, and ends any refresh token of the client left in this
  core's keyspace; it prints the counts. Each user's next authorization is a fresh consent. `revoke`
  and `suspend` print it as the next step, to run on each core. Rows are deleted as
  `accesses.delete` does (deletion records, access index tombstones) but without its post-delete
  hooks: the counterparty of a deleted CMC data-grant gets no revoke notice (the app side's stale
  relationship record clears at its next failing call). The data-grants purged are those a session of
  the client is bound to; two app-account clients registered on the same offer share the user's
  data-grant, so purging either deletes it for both (both re-consent). Introspection answers
  `active: false` at once; the CLI sends no cache invalidation, so an API worker that cached a deleted
  session keeps honouring it up to the access cache's lifetime, `caching:accessMaxAgeSeconds` (default
  60 s), per worker.
- **Removed: the setting `oauth:requireAppAccountMfa`.** It was never enforced; a core where it is
  still set logs a warning at boot.

### OAuth2 redirect URIs

- **`http://localhost` is a loopback host.** A client registered with
  `http://localhost/<path>` is accepted with any port at `/authorize`, as `127.0.0.1` and `[::1]`
  already were (RFC 8252 § 7.3). The host string must match exactly: a registration for `127.0.0.1`
  does not admit `localhost` and the reverse, register each form the client sends; subdomains of
  `localhost`, `localhost.` and `https` are not relaxed. Native and CLI clients that pick an
  ephemeral port on `localhost` now work with one registered URI per host form. A row already
  registered with `http://localhost:<port>/<path>` now accepts any port too. A presented redirect URI
  containing a control character (tab, newline) is refused.

## 2.0.0-rc.70 - 2026-11-02

> **Upgrade advice for operators.** Before deploying: (0) set `oauth:stateKey` on every core where
> `oauth:consentUrl` is set and `sso:stateKey` on every core where `sso:enabled` is true: the boot now
> refuses a missing one (a core whose 2.0.0-rc.69 boot log showed no `stateKey` warning has them);
> (1) for every registry OAuth client whose
> sessions create accesses, webhooks or CMC capability requests, run `node bin/oauth-client.js update
> <clientId> --allow-feature accessCreation` (keep the features already allowed in the same command):
> registry grants now forbid `accessCreation` by default; (2) re-register with a distinct `kid` on
> every key any `private_key_jwt` client whose inline key set holds several keys without one: such a
> client gets `invalid_client` until then (every core reports these rows at boot); (3) OAuth clients
> that test for `invalid_request` on an audience refusal now get `invalid_target`. Schema migration:
> PostgreSQL adds the column `accesses.last_login` (migration v4). It runs at boot when
> `migrations.autoRunOnStart` is true (the default); with it false, run `node bin/migrate.js up` BEFORE
> switching to 2.0.0-rc.70, or password sign-in fails until it has run. SQLite needs none.
> See "BREAKING" in the entries below.

### BREAKING: the state keys are required

- **BREAKING (configuration): `oauth:stateKey` is required on every core where `oauth:consentUrl` is
  set, and `sso:stateKey` on every core where `sso:enabled` is true.** The boot now refuses an empty,
  placeholder or unexpanded `${…}` value (in production also one shorter than 16 characters), naming
  the key; `bin/check-config.js` reports the same problem. The fallback on `auth:adminAccessKey` is
  removed: a consent state or a sign-in state cookie signed with the admin-derived key is refused. To
  generate a key: `openssl rand -base64 32` (44 characters; at least 32 are expected, a shorter key
  gets a boot warning), one per key and per core, distinct from each other and from
  `auth:adminAccessKey`. A core whose boot log showed no `stateKey` warning on 2.0.0-rc.69 already
  has what it needs. Setting a key only cancels the consent screens or sign-ins open at that moment.

### OAuth client authentication and token lifetimes

- **`private_key_jwt` accepts ES384 and RS384 assertions, as well as ES256.** A client's key set may
  hold EC P-256 (ES256), EC P-384 (ES384) and RSA keys of 2048 bits or more (RS384); each algorithm is
  verified only with a key of its own type, so an assertion naming an RSA algorithm and an EC key (or
  the reverse) is refused. `token_endpoint_auth_signing_alg_values_supported` lists `ES256`, `ES384`,
  `RS384`. A key may carry `alg` (then it verifies that algorithm only), `use` (`sig` only) and
  `key_ops` (must include `verify`). A client with one ES256 key and no pinned list authenticates as
  before.
- **BREAKING (clients with several inline keys without a `kid` on each): a set of more than one key
  needs a distinct `kid` on every key, and an assertion verified against such a set must name its key
  in the `kid` header.** Before, an assertion without `kid` was tried against every key. A client
  registered with several kid-less keys (for instance during a key rollover) now gets
  `invalid_client` on every token request, and any `update` of its row (even of an unrelated field) is
  refused until the set carries a `kid` on every key. Remedy: `bin/oauth-client.js update <clientId>
  --jwks-file <set with a distinct kid per key>`, and sign assertions with the matching `kid`. Every
  core reports such a row at boot. Also: a header `kid` of `""` is refused (it was read as absent),
  and a stored `kid` over 256 characters makes its key unusable.
- **Pinned algorithms per client: `tokenEndpointAuthSigningAlgs`** (operator CLI `--signing-alg`,
  repeatable). When set, an assertion signed with another algorithm is refused, even one the server
  supports (an RS384 assertion against a client pinned to ES384). Absent: any supported algorithm that
  fits a key of the client's set. Every pinned algorithm must fit a key of an inline set.
- **`jwks_uri`: a client's key set by reference** (CLI `--jwks-uri <https-url>`, excludes an inline
  set). The core fetches it as a counterparty call: `https` only, no redirect followed, a 200 answer
  of at most 64 KiB, loopback / private / link-local addresses refused before any connection (the
  `cmc.allowedPrivateHosts` exceptions apply, and so does the trust by name of the platform's own
  host names: `core.url`'s host, `dns.domain` and below, the `service.api` host), a 5 second
  timeout. A fetched set is cached 5 minutes per core; an assertion naming a `kid` the cached set
  lacks fetches it again (at most every 30 seconds). A failed fetch keeps the last set fetched in use
  (retried every 30 seconds); a URL never fetched successfully is refused for 30 seconds after a
  failure. A published set may hold up to 100 keys. Unusable keys of a fetched set (encryption keys,
  other types) are skipped; a key carrying private members refuses the whole set. Every failure is
  the uniform `invalid_client`; the reason (of every refused assertion) is in the server log.
- **Per-client token lifetimes**: `accessTokenTTL`, `refreshTokenTTL`, `refreshTokenAbsoluteTTL`
  (seconds; CLI `--access-token-ttl`, `--refresh-token-ttl`, `--refresh-token-absolute-ttl`, `none`
  clears). The `oauth:` settings of the same names are the platform's values and caps: a client's
  longer value is clamped to them at use. They apply to the session minted at consent, the code
  exchange, refresh and `client_credentials`; `expires_in` follows. **`offlineAccessAllowed: false`**
  (CLI `--offline-access false`) withholds refresh tokens from a client: `offline_access` is dropped
  from a registry client's request, the code exchange issues no `refresh_token`, and a refresh token
  issued before is refused (`unauthorized_client`) without being used up.
- **Secret rotation with a window: `bin/oauth-client.js rotate-secret <clientId> --previous-valid-for
  <seconds>`** (at most 30 days) keeps the replaced secret valid at client authentication until then
  (`previousSecretHash`, `previousSecretExpiresAt` on the client; `show` prints `(set)` and the end of
  the window). Without the flag the replaced secret is refused at once, as before. A second rotation
  ends the older secret; changing the client's authentication method drops it.
- **`/oauth2/authorize` refuses a `scope` longer than 8192 bytes** (`invalid_scope`, redirected to the
  client): every scope token travels in the signed state and the consent redirect.
- Operator CLI: `create`, `create-registry` and `update` take `--jwks-uri`, `--signing-alg`, the
  lifetime flags and `--offline-access`; `show` lists each key's `kid`, `kty`, `crv`, `alg` and
  thumbprint (RSA keys included), the pinned algorithms and the client's lifetimes.

### OAuth: what a session may create, and what happens to it when the grant changes

- **New feature permission `accessCreation`** (`{ feature: 'accessCreation', setting: 'forbidden' |
  'allowed' }`, default allowed, additive). An access carrying `accessCreation: forbidden` cannot
  create accesses (`accesses.create`, `403 forbidden`), webhooks (`webhooks.create`, `403`) nor CMC
  capability requests (invites: `events.create` of a `consent/request-cmc` event with
  `capabilityRequested: true`, `403`); it
  still manages, updates and deletes the accesses it created before, and the owner can still update
  it. Like `webhooks` and `secretSharing`, the restriction is handed down to every access it reaches
  (an access it updates carries it).
- **BREAKING (registry clients whose sessions create accesses, webhooks or CMC capability requests): registry grants forbid
  `accessCreation` by default**, with `webhooks` and `secretSharing`, unless the client row allows it
  (`bin/oauth-client.js --allow-feature accessCreation`; `show` and `create-registry` list it among
  the forbidden features). Applied at each consent, like the other defaults: a grant made before this
  release gets it at the user's next consent, and from then on that grant's sessions are refused
  `accesses.create`, `webhooks.create` and CMC capability requests (`403`). The forbid then sticks: every later re-consent
  keeps it, allowing the feature on the client row afterwards does not lift it, only the account
  owner can remove it from each grant. **Operator action BEFORE deploying:** for every registry
  client whose sessions create accesses, webhooks or CMC capability requests, run `node bin/oauth-client.js update <clientId>
  --allow-feature accessCreation` (keep any feature already allowed on the row in the same command,
  the flag replaces the list).
- **An access an OAuth session creates belongs to the session's grant.** It carries
  `clientData.oauth = { dataGrantId }` (written by the server; its `createdBy` stays the session).
  When the grant's permissions change (a re-consent, the owner's `accesses.update` on the grant, a CMC
  consent scope update), after the sessions are re-cut, each live such access is narrowed to what the
  grant still reaches (stream by stream, through the stream tree: one on a stream below a granted
  one is kept at the level the grant reaches it with), never widened; one left with no reach is
  deleted. The rewrite keeps its token and writes no history row; access-change
  notifications are sent. Deleting the grant deletes them, whichever session created them and
  whether that session has since expired or been retired by a refresh. Accesses a session created
  before this release are matched by their `createdBy` (a session of the grant, expired ones
  included). `accesses.create` refuses `clientData.oauth` from the body, as before.
- **`accesses.update` on an access an OAuth session created refuses `clientData: null` and any change
  to `clientData.oauth`** (`403 forbidden`, as on sessions and grants): the binding cannot be wiped.
  Was accepted on such an access before this release. Per-key `clientData` edits (`{ k: 'v' }`,
  `{ k: null }`) still work and keep the binding.

### OAuth resource indicators (RFC 8707)

- **`/oauth2/authorize` accepts RFC 8707 `resource` as a synonym of `aud`** (GET and POST): one value
  per authorization, validated against the client's registered audiences; `aud` and `resource`
  together must name the same resource (`invalid_request` otherwise); a trailing slash and the case
  of the scheme and host are ignored when comparing. Clients registered for any audience, and
  clients without an audience list, now get the named resource stored and answered as `aud` by
  `/oauth2/introspect` (it must be an absolute ASCII https URL without fragment or user information,
  at most 512 bytes, http only on a loopback host).
- **BREAKING (OAuth clients): refusals about the audience answer `invalid_target` (RFC 8707) instead
  of `invalid_request`**: missing on a client with registered audiences, not registered, malformed.
  A malformed `aud` sent by a client registered for any audience, or by a client without an audience
  list, used to be ignored and is now refused with `invalid_target`.
- **`/oauth2/token` accepts `resource` (RFC 8707 § 2.2) on the authorization-code and refresh-token
  grants**: it must be the resource the authorization named, else `invalid_target`; the code is
  consumed like any other binding failure, a refresh token stays usable. A refresh token issued
  without an audience (any chain from before this release) ignores `resource` and stays unbound
  until the user re-authorizes. `client_credentials` ignores it.
- OAuth extension: the response hooks (`tokenResponse`, `idTokenClaims`, `introspectionClaims`)
  receive `ctx.audience`, the resource the authorization named (optional context field, no contract
  version change).

### Fixes

- **Security: `GET` / `POST /oauth2/authorize` no longer spends super-linear time on a long `aud`.**
  For a client registered with a list of audiences, the trailing-slash trim of `aud` used a regular
  expression that is quadratic on a long run of slashes: one unauthenticated request with a ~100 kB
  form body blocked a worker for several seconds. The trim is now a linear loop, and an `aud` /
  `resource` value is size-capped before any comparison (at `/oauth2/authorize` and `/oauth2/token`).
  Only clients with an audience list were reachable (registry clients created with `--audience`).

- **A request authenticated by `private_key_jwt` no longer needs `client_id` in the body: it is taken
  from the assertion.** RFC 7521 § 4.2 and RFC 7523 § 3 make `client_id` optional next to a
  `client_assertion`, but `/oauth2/token` (every grant), `/oauth2/introspect` and `/oauth2/revoke`
  answered `invalid_request` ("client_id is required") or `invalid_client` without it, which refused
  every client sending only the assertion. The client is now the assertion's `iss` (which must equal
  its `sub`), authenticated as before (its key set, `aud`, `exp`, single-use `jti`). A `client_id` in
  the body or in HTTP Basic that differs from `iss` is still refused, and an assertion that names no
  client, an unknown one or one without a key set gets the same `invalid_client` answer, before an
  authorization code is used up.
- **The id_token `auth_time` is the time of the user's last completed sign-in, not the creation of
  the sign-in access.** It was the creation of the personal access the user consented with, which a
  later sign-in to the same app keeps, so `auth_time` could be days older than the authentication
  behind the consent. Each completed sign-in (password, password plus second factor once the factor
  is verified, or identity provider) is now recorded on that personal access, and `auth_time` is that
  time. A personal access not signed in since the upgrade reports its creation time until its next
  sign-in. `max_age` and `prompt` are still not honoured.
- **Personal accesses report `lastLogin`** (read-only, seconds) in `accesses.get` and
  `getAccessInfo`: the time of the last completed sign-in on that access. It cannot be set by
  `accesses.create` or `accesses.update`.
- **`accesses.create` refuses `lastUsed`** (`invalid-parameters-format`, like any other read-only
  property), as `accesses.update` already did (`forbidden`). It was stored as given, so an account
  holder could create an app access with a `lastUsed` far in the future and keep the account looking
  in use, past its inactivity auto-deletion date. A client that sent `lastUsed` on create
  (it was never meant to be set) now gets an error and must drop it. Account activity, which drives
  the inactivity schedule, also ignores a stored `lastUsed` more than one hour past the current time.

## 2.0.0-rc.69 - 2026-11-02

> **Upgrade advice for operators.** Two new per-core secrets: set `oauth:stateKey` on every core
> and `sso:stateKey` on every core where `sso:enabled` is true (each a random value of at least 32
> characters, distinct from each other). Until set, both are derived from `auth:adminAccessKey` and
> the boot logs a warning; 2.0.0-rc.70 requires `oauth:stateKey` when `oauth:consentUrl` is set and
> `sso:stateKey` when `sso:enabled` is true.
> `oauth:audAllowList` is removed (it was never enforced; a configuration that still sets it gets a
> boot warning). No migration. See "Changed" below.

### OpenID Connect for registry clients (new, opt-in)

- **On when `oauth:signingKeys` lists at least one key** (per core, YAML only): RS256 only, RSA keys of
  at least 2048 bits, unencrypted PEM, each with a unique `kid` and exactly one of `privateKeyFile` /
  `privateKeyPem` (`alg`, if given, must be `RS256`). A malformed entry stops the boot. With no key,
  `openid` is refused at `/oauth2/authorize` (`invalid_scope`) and both documents below answer 404.
  `openid` is a scope of registry clients only.
- **Key rotation by ordering** (the first key signs, every listed key is published in the JWK Set,
  served with a 5-minute cache): (1) add the new key SECOND and restart, then wait at least the JWK
  Set cache lifetime (longer if your relying parties cache it longer) so it is published before it
  signs; (2) move it FIRST and restart: it signs from then on; (3) once `oauth:idTokenTTL` has passed,
  remove the old key.
- **`id_token` at the code exchange** of a registry client granted `openid`: RS256, header `{ alg, kid,
  typ: 'JWT' }`, claims `iss`, `sub` (the user's stable internal id, not routable, or for a
  pseudonymous grant the grant's alias, see below; never the username),
  `aud` and `azp` (the client id), `iat`, `exp` (`oauth:idTokenTTL`, default 300 s, at most 3600 s),
  `auth_time`, `nonce` (when the request sent one), plus the extension's `idTokenClaims(ctx)` fields
  (same context as `tokenResponse`; a core claim is refused, a failing or late hook answers 500 before
  any refresh token is stored). **No `id_token` on refresh.** `auth_time` is a LOWER BOUND: the
  creation of the personal access that consented, which a later sign-in to the same app keeps, so it
  may be much earlier than the authentication behind the consent, never later. `max_age`, `prompt` and
  `at_hash` are not supported (`/oauth2/authorize` ignores `max_age` and `prompt`).
- **`nonce`**: 1 to 512 characters, carried in the signed state and the code, echoed in the id_token,
  and accepted once per client across the platform: an authorization request reusing a nonce that
  already went into an id_token is refused (`invalid_request` "nonce already used"), and of two codes
  carrying the same nonce only the first exchange answers (the second: `invalid_grant`, its session
  removed).
- **`GET /.well-known/openid-configuration`**: the authorization-server metadata plus
  `subject_types_supported: ['public', 'pairwise']`, `id_token_signing_alg_values_supported: ['RS256']`, `claims_supported` (the
  core's claims and the extension's `claimsSupported`). **`GET /oauth2/jwks`**: the public keys (`kty n
  e kid alg use` only). With a key, `/.well-known/oauth-authorization-server` gains `jwks_uri`, and
  `openid` joins `scopes_supported`.

### Pseudonymous OAuth subjects

- **Pseudonymous subjects are served** (they were refused in 2.0.0-rc.68). An offer asking for a
  pseudonym (`randomAlias: true` from the grammar), and every request of a `pairwise` client, make an
  aliased grant: the grant carries a routable alias (`r-` + 8 characters), one per user and client, kept
  across refreshes and re-consents, and every session minted under it (at the consent and at each
  refresh) carries the same alias. The app knows the account by that alias only: the subject of its
  token responses, extension hooks, `id_token` and introspection answers (`sub`) is the alias, the
  token responses carry no `apiEndpoint`, and the session's `access-info`, own `apiEndpoint`
  (`accesses.getOne`), its introspection `api_base` and every access it creates (they carry the alias
  too) name the alias; the account's username reaches the app in no answer. The grammar's `echo` is
  told whether the subject is an alias (`aliased: boolean` in its context, an optional field,
  `apiVersion` unchanged; at the consent, the code exchange, refresh and introspection alike), so it
  can name a pseudonym marker for a pairwise client that did not ask for one. Revoking a token
  (`/oauth2/revoke`) or the retirement of a session on refresh keeps the alias with the grant. A session is used at its alias only (see the alias-bound addressing entry below). The alias is
  released when its last holder is deleted: deleting one session keeps it (the grant and the other
  sessions hold it); deleting the grant (its sessions, expired ones included, and what they created go
  with it), a change of subject mode, refresh-token reuse or the account's deletion releases it, and a
  later consent gets a new one. A grant made before the operator revoked its client id (then registered
  again under the same id) is withdrawn at the next consent and a fresh one made, a new alias with it.
  `bin/oauth-client.js create-registry --subject-type pairwise` no longer prints a warning.

### Changed

- **Operators: set `oauth:stateKey` on every core.** The consent-flow state (carried from
  `/oauth2/authorize` to the consent page and back) is now signed with its own secret, per core, used
  for nothing else (a random value of at least 32 characters, e.g. `openssl rand -base64 32`). While it
  is empty, the key is still derived from `auth:adminAccessKey` and every boot logs a warning; a later
  release will require it. A set value that is a placeholder, an unexpanded `${…}` reference or a
  published example refuses the boot. Setting it only cancels the consent screens open at that moment;
  once set, a state signed with the admin-derived key is refused. The install wizard writes one.
- **Operators: set `sso:stateKey` on every core where `sso:enabled` is true.** The third-party sign-in
  state cookie (set by `/auth/sso/<provider>/start`, read back by the callback on the same core) is
  now signed with its own secret, per core, used for nothing else and distinct from `oauth:stateKey`
  (a random value of at least 32 characters, e.g. `openssl rand -base64 32`). While it is empty, the
  key is still derived from `auth:adminAccessKey` and every boot with sign-in enabled logs a warning; a
  later release will require it. A set value that is a placeholder, an unexpanded `${…}` reference or
  a published example refuses the boot. Setting it only cancels the sign-ins in progress at that
  moment (at most 10 minutes; the user starts again); once set, a cookie signed with the admin-derived
  key is refused. The install wizard writes one.
- **`oauth:audAllowList` is removed** (it was never enforced): the `aud` values a client may name are
  registered per client (`create-registry --audience`). A configuration that still sets it gets a boot
  warning.
- On a re-authorization of a registry client with per-entry choice, every requested entry the user's
  current grant does not hold is offered unticked (`optIn`) unless the request marks it mandatory: a
  stream the user declined at an earlier consent is no longer pre-ticked on the next launch, and a scope
  the app adds later needs a positive tick (or `mandatory`).
- **BREAKING: an aliased access is used at its alias only (alias-bound addressing).** An access
  carrying an alias (created with `randomAlias`, an OAuth session of a pseudonymous grant, or an
  access created by such an access) is accepted only on requests addressed by that alias: HTTP
  (`https://<alias>.<domain>/…` or `/<alias>/…`), the socket.io namespace `/<alias>`, the
  high-frequency series URLs `/<alias>/events/<id>/series` and `/<alias>/series/batch`, attachment
  downloads with a `readToken`; at the username, a former username or another access's alias it is
  refused. An access without an alias is accepted at the account's username and former usernames, and
  refused at an access's alias. The owner's personal (sign-in) token is accepted at any of them. A
  refusal is exactly the answer to an unknown token (403 `invalid-access-token` "Cannot find access
  from token.", no `Pryv-Access-Id` header), also for an expired access, so a token tells nothing about
  the account behind another name. Until now any token of an account worked at any of its names, so
  the holders of two aliased accesses could learn whether their aliases were one person. Clients that
  address an access by its own `apiEndpoint` are unaffected; a client that called the username (or
  another alias) with an aliased token, or an alias with a non-aliased token, must use the access's own
  `apiEndpoint`.
- **BREAKING: an access created by an aliased access carries the creator's alias** (unless it asks for
  its own with `randomAlias`), so its `apiEndpoint` names the alias, not the username, and it is used
  at that alias only (not at the username, where such a child of a `randomAlias` app worked until
  now). Accesses such an app created before this release keep their username-based `apiEndpoint` and
  stay usable at the username. Deleting such an access keeps the alias while another access still
  carries it; an alias is released when its last holder is deleted (an expired access still holds it
  until then; one left expired under a deleted access that shared its alias is deleted with it).
- **Sign-in and password reset are refused at an access alias.** `POST /<alias>/auth/login` addressed
  by an `r-` alias answers one fixed error (400 `invalid-operation` "The username in the path does not
  match that of the credentials."), whatever the credentials, before any password check and without
  counting a failed sign-in for the account: the answer no longer tells whether a guessed username is
  the account behind the alias, and an alias holder can no longer delay the owner's sign-in.
  `POST /<alias>/account/request-password-reset` is refused the same way (400 `invalid-operation`), so
  an alias holder cannot send reset mails to the owner. Both are unchanged at the username and at a
  former username.
- Deleting a consent grant (registry or CMC) deletes its expired OAuth sessions too, not only the live
  ones (they could no longer authenticate; they are no longer left in the access list).

### Fixes

- **Operator CLI: `bin/oauth-client.js update` applies every registry flag.** On a registry client,
  `--policy-uri`, `--tos-uri`, `--contact`, `--extra` and `--launch-type` were accepted and silently
  ignored; they are now applied, parsed as `create-registry` parses them (a repeatable flag replaces the
  stored list; `none` clears the field). `--auth-method` is applied too: the credentials on file follow
  the method (a change to `client_secret_basic` mints a secret, printed once, and drops the key set; a
  change to `private_key_jwt` needs `--jwks-file` / `--jwks-json` and drops the secret; a change to
  `none` drops both and needs `--yes`). On a registry client, `create-registry` and `update` accept
  `--jwks-file` / `--jwks-json` with `private_key_jwt` only (before, `create-registry` stored a key set
  next to `none` or `client_secret_basic`, which `/oauth2/token` then accepted as a second credential).
  These flags are refused on app-account clients. `update` echoes `--audience` / `--any-audience`,
  `--allow-insecure-redirect` and `--allow-feature` as `create-registry` does. `--scope` splits
  space-separated tokens on `update` and `create` as on `create-registry`. `create`, `create-registry`
  and `update` refuse an unknown flag, and a flag that needs a value given without one, instead of
  ignoring it. `rotate-secret` refuses a client whose auth method uses no secret (`none`,
  `private_key_jwt`) instead of writing a secret hash next to it.
- **Operator CLI: `show` no longer prints the client secret's hash** (an offline-guessable value in
  terminal scrollback); it prints `"clientSecretHash": "(set)"` when the client has a secret.

### OAuth token introspection, revocation, and the life of a refresh chain

- **`POST /oauth2/introspect` (RFC 7662).** For resource servers: a confidential client (a secret or a
  key set on file) registered with `--can-introspect` (`bin/oauth-client.js create-registry` and
  `update`, any client; `--can-introspect false` withdraws it), not suspended; any other caller gets
  one uniform `401 invalid_client`. Any core answers for any OAuth session token: a token whose session
  lives on another core answers `421 { "error": "wrong_core", "coreUrl": "<home core>" }`; the home
  core re-reads the session and answers `{ "active": false }` when it is deleted, expired, its consent
  grant is gone, or its client is revoked, suspended or gone. An active answer carries `scope` (for a
  registry client's session, the same scope answer as the token endpoint, recomputed from the session
  as it stands; omitted for an app-account session), `client_id`,
  `exp`, `iat`, `sub`, `iss`, `token_type`, `aud` and `cnf` (DPoP-bound sessions), plus two extension
  members (not standard claims, answered only to these callers, never in a token response):
  `api_base` (the account's API base URL, no credential in it) and, for a registry client's session,
  `permissions: [{ streamId, level }]` (the stream permissions the session holds now, as the core
  enforces them; feature entries are left out). Registry clients' extension hook
  `introspectionClaims` adds its own members. The discovery document advertises
  `introspection_endpoint`.
- **`POST /oauth2/revoke` (RFC 7009).** A client revokes its own tokens (client authentication as at
  the token endpoint; a public client names itself with `client_id`; `token_type_hint` is honoured as
  a hint). Revoking either token of a refresh chain ends that chain: an access token's OAuth session
  is deleted, which also ends its refresh chain; a refresh token is ended and the session it
  currently backs is deleted. The user's consent grant and the client's other chains (other devices
  or launches) stay: a sign-out on one device logs out nowhere else and asks for no new consent. A
  refresh token issued before this release ends alone (its session lives out its lifetime). An
  unknown token, another client's token, or one already ended answers `200` (no oracle); a token
  whose session or chain lives on another core answers `421` with that core's URL. CORS as on
  `/oauth2/token`. The discovery document advertises `revocation_endpoint`.
- The discovery document lists `client_secret_post` in `token_endpoint_auth_methods_supported` (and
  in the introspection and revocation lists): a secret in the form body was already accepted.
- **Deleting an OAuth session ends its refresh chain.** A session deleted from the account (the
  account's `accesses.delete`, the re-cut of a session a grant change left with no reach, a revocation)
  takes the refresh token issued with it along: the next refresh is `invalid_grant`, and replaying
  that token is refused without being treated as theft (the grant stays). Sessions minted before this
  release are not linked to their refresh token and delete as before (their chain continues from the
  grant).
- **Refreshing an OAuth token now retires the access token it replaces:** the previous access token of
  that refresh chain expires `oauth:refreshRetireGraceSeconds` (default 60) after the refresh instead
  of living out `oauth:accessTokenTTL`. Requests already in flight finish within the grace; the
  account's access list shows one live session per client chain. Other chains of the same client
  (another device) are not affected. Sessions minted before this release are not linked to their
  chain and still expire on their own. A shared access the retired session created is kept.
- A refresh refused for good after its token was used (the absolute lifetime is exceeded, the
  consent grant is gone, the client's kind changed) no longer leaves the token looking rotated: a
  later replay of it is refused without collapsing the user's grant.
- Fix: a refresh whose client authentication fails (a wrong or missing secret or assertion), or that
  presents a refresh token issued to another client, no longer consumes the refresh token: the token
  keeps working for the client it was issued to. Before, such a request used the token up, and the
  legitimate client's next refresh was taken for a reuse that withdrew the user's consent. A rotated
  refresh token presented by another client is refused without that collapse either.
- A refresh whose session was deleted (or whose token was revoked) while the refresh was in progress
  now answers `invalid_grant` and ends the tokens it had just issued.
- Registry clients: the scope recorded for a consent (the audit rows of the consent, the code exchange
  and the refreshes) is the scope actually granted, as the token endpoint answers it, not the
  requested one; and the token endpoint's scope answer at the code exchange follows the session as it
  stands (a grant narrowed between the consent and the exchange narrows it), as at refresh and at
  introspection.
- An OAuth session row stores one spelling per stream (`:local:a` is stored as `a`), as
  `accesses.create` does.
- Registry clients: the composed consent screen (the signed-in `/oauth2/authorize/offer`) shows a
  feature the request asks to allow, but that the client's grants forbid by default (`webhooks`,
  `secretSharing` without `--allow-feature`), as the locked forbid it becomes (`setting: 'forbidden'`,
  `mandatory: true`), on a first consent as on a re-consent; before, the first consent showed it as
  allowed.

## 2.0.0-rc.68 - 2026-10-30

### OAuth registry clients and the OAuth extension (new, opt-in)

- **Registry clients: OAuth clients registered by the operator, with no app account.**
  `bin/oauth-client.js create-registry <clientId> --redirect-uri <uri> --scope <s> --audience <url>
  [flags]` registers one on any core (`--auth-method none|client_secret_basic|private_key_jwt`, the
  secret printed once; `--extra key=value` static token-response fields; `--name`, `--logo-uri`,
  `--client-uri`, `--policy-uri`, `--tos-uri`, `--contact`, `--launch-type`). `suspend` / `resume
  <clientId>` refuse or restore the client everywhere (`/oauth2/authorize`, `/offer`, `/accept` (for every
  client kind), `/token`, refresh; a refused refresh consumes nothing, so the app's refresh token works
  again after `resume`; access tokens already issued keep working until they expire); `update` takes the
  registry flags; `show` prints the row. Registration rules: at least one `--audience`, or
  `--any-audience` to register the client explicitly for any audience; plain-http redirect URIs only on
  a loopback host unless `--allow-insecure-redirect` is given (`--allow-insecure-redirect false`
  withdraws it; these boolean flags take no value, `true` or `false`, anything else is refused).
- **`create-registry` requires `--subject-type public|pairwise` (no default) and echoes it.** `update
  --subject-type` needs `--yes` when it changes the value (existing grants switch at each user's next
  consent, with acknowledgement, see below); `list` shows `<clientId>  <kind>  <status>
  <subjectType|->` per client; a registry row stored without a subject type reads as `public`, is
  reported at boot and by `show`, and `update` on it asks for `--subject-type`. `pairwise` is accepted
  with a warning (it is refused at `/oauth2/authorize` on this core for now).
  `client_credentials` and DPoP-bound tokens are not available to registry clients (a DPoP proof at
  `/oauth2/token` is refused with `invalid_request` before the code or refresh token is used).
- **OAuth extension entry point (`customExtensions:oauthExtension`, options in
  `oauth:extensionOptions`).** A module exporting a factory that returns `{ apiVersion: 1, name,
  scopeGrammar: { parse, echo, supported? }, tokenResponse? }` maps a registry client's whole scope
  string to a consent offer of Pryv permissions and may add fields to its token response. Loaded at
  boot: a module that cannot be loaded, or breaks the contract, fails the boot. A registry client's
  registered `scope` is its maximum scope set in the grammar; a request beyond it is `invalid_scope`.
  Whatever the grammar answers, the core refuses account and system streams, every stream (`*`), the
  `manage` level, two permissions on one stream in an offer and a token the client did not send
  (`invalid_scope`), and removes `defaultName` / `name` from the offer and from the consent UI's
  `grantedPermissions` (a registry consent never creates a stream). The token response `scope` of a
  registry client is the grammar's echo over the permissions actually minted, checked by parsing it
  again with the same grammar: it may name tokens the client did not request (a narrowed token after
  a partial consent, a per-stream token, a marker), it is refused (`server_error`, logged) when it
  claims a stream or a level the session does not hold, and the server logs an echo that leaves held
  reach unnamed. It narrows when the user unticked part of the offer or the grant was narrowed; a
  refresh refused this way leaves the refresh token usable. The subject handed to
  the extension (and the hook fields built on it) is the user's internal id, not the username and not
  routable; `apiEndpoint` is sent. `offline_access` asks for a refresh token; `openid` is refused on
  this core. Without the extension every registry client's `/oauth2/authorize` answers `invalid_scope`.
- **Pseudonymous subjects are refused for now**: an offer asking for a pseudonym and any request of a
  `pairwise` client answer `invalid_scope` "pseudonymous subjects are not available on this core".
- **Offer by reference: `POST /oauth2/authorize/offer`** `{ state }` answers `{ client: { clientId,
  clientName, logoUri, clientUri, policyUri, tosUri }, offer, scope }` for a registry client (`Cache-Control:
  no-store`, unauthenticated like `/oauth2/authorize`). The signed state carries the offer's digest only;
  `/offer` and `/oauth2/authorize/accept` re-derive the offer and refuse a state whose client or grammar
  changed since (`invalid_request`, restart the flow). `offer.entryLabels` (display labels keyed
  `s|<streamId>|<level>` / `f|<feature>|<setting>`, values `{ [lang]: text }`) and the texts are passed
  through unchanged. App-account clients keep the offer inside the state, unchanged.
- **`POST /oauth2/authorize`** with a form body works like `GET`; a JSON body or a parameter given twice
  is refused (HTML 400). A client registered with audiences must name one in `aud` (trailing slash
  ignored), else `invalid_request`.
- Registry grants: the durable consent record is an app access `oauth-grant:<clientId>` (no expiry;
  one the owner let expire is replaced at the next consent). A grant withdrawn between consent and
  code exchange answers `invalid_grant` at `/oauth2/token`.
- **Composed re-consent of registry clients.** `POST /oauth2/authorize/offer` takes an optional
  `username` + `userToken` (the owner's personal token): it then answers the consent screen composed
  of the user's current grant and the request, one entry per stream at the level covering both
  (entries already granted flagged `currentlyGranted: true`, a stream entry also with `currentLevel`,
  the level held now; a new `optIn` entry stays unticked; the grant's forbidden features shown,
  locked), plus `shownDigest` (opaque), `currentGrant: { subjectMode: 'account' | 'pseudonym' } |
  null`, `subjectChange` and `authenticated: true`; not cached. Another token answers the request
  alone plus `authenticated: false` (`authenticated` is absent when no sign-in was attempted). `read`
  held and `create-only` requested on one stream is `invalid_scope`. `POST /oauth2/authorize/accept`
  takes `shownDigest` (and
  `acknowledgeSubjectChange`): with it, the grant becomes exactly what the user ticked (unticking
  narrows), the grant's forbidden features and exclusion masks kept; a `shownDigest` that no longer
  matches answers 400 `invalid_request` with `reason: 'consent-out-of-date'` (restart the flow).
  Without `shownDigest` the consent is joined into the grant per stream and never narrows: per-stream
  narrowing on re-consent needs the consent UI release that posts `shownDigest`. Both fields are
  ignored for app-account clients.
- **`reason` on `/oauth2/authorize/*` errors.** An error body may carry an optional machine-readable
  `reason` beside the OAuth `error`: `consent-out-of-date`, `subject-change-unacknowledged`,
  `permission-level-conflict` (a level conflict with the grant, at `/offer` and `/accept`),
  `keep-one-stream` (a registry consent keeping no stream), `consent-widens-offer` (the kept subset
  would widen the offer through the stream hierarchy).
- **A change of subject mode must be acknowledged.** When the request's subject mode (account id or
  pseudonym) differs from the current grant's, `/offer` reports `subjectChange: { from, to }` and
  `/accept` requires `shownDigest` and `acknowledgeSubjectChange: true`, else 400 `invalid_request`
  with `reason: 'subject-change-unacknowledged'`. Then the old grant is withdrawn (its sessions and
  refresh chains end, its alias is released) and a new one is made; `oauth.consent.granted` carries
  `subjectChange`.
- **Registry grants forbid `webhooks` and `secretSharing` by default**, unless the client row allows
  the feature (`create-registry` / `update --allow-feature webhooks|secretSharing`, repeatable, `none`
  clears; printed by `show`). Applied by the core at every consent, never shown on the consent screen,
  and carried by the sessions. Allowing a feature later does not lift its forbid on grants that already
  carry it: a forbid on a grant is kept by every re-consent (only the owner can remove it).
  `bin/oauth-client.js update` writes nothing when nothing changed.
- **In a consent offer, a forbidden feature is always mandatory** (it cannot be unticked, whatever the
  offer says: OAuth and CMC offers, and the `consent` sidecar of an auth request on `/reg/access`), and
  one marked `optIn` is refused. A forbidden feature never exceeds
  a registry client's maximum scope set.
- **A change to a consent grant reaches its live sessions at once.** When a grant's permissions change
  (a re-consent, the owner's `accesses.update` on a registry or CMC grant, a CMC consent scope update),
  each live OAuth session of the grant is brought to what its next refresh would mint: its chain's
  consent under the grant as it now stands (narrowed, or widened back, never beyond either). A session
  left with no reach is deleted; its chain's next refresh is then refused (`invalid_grant`) unless the
  owner has widened the grant again before it. A session records its chain's consent in the
  server-owned `clientData.oauth.chain`.
- `/oauth2/authorize/accept` accepts only the account owner's personal token (another token of the
  user: 403 `access_denied`); the signed-in `/offer` answers such a token with the request alone and
  `authenticated: false`.
- A refresh that fails on the server side (the extension's hook failing or timing out, a storage error)
  no longer uses up the refresh token: the app's retry is a plain refresh, not a reuse that would end
  the grant.

### Changed

- **BREAKING (for a client that wrote it; none known): `clientData.oauth` is server-owned.**
  `accesses.create` refuses an access carrying `clientData.oauth` (403 `forbidden`), and
  `accesses.update` refuses any change to the whole `clientData.oauth` sub-object (403); an update
  sending it back unchanged, or not touching it, passes. The OAuth flow writes it itself (a session's
  link to its consent grant, a registry grant's client).
- The OAuth session minted at `/oauth2/authorize/accept` is now written by the server like refreshed
  sessions: its `createdBy` is `system` (it was the personal access that consented), and it no longer
  produces an `accesses.create` row in the user's audit log (the consent is recorded by
  `oauth.consent.granted` and by the grant's own create / update rows). It starts under the grant's
  restrictions as it stands (an exclusion mask or a forbidden feature the owner set on the grant, a
  registry client's default forbids), as its refreshes will; CMC grants included.
- One more replicated platform write per OAuth session mint (code exchange and refresh, every client):
  a session index row `oauth-at/<sha256(token)>` (user id, client, core; no token, no username).
- A `consent/request-cmc` offer naming one stream twice (in any spelling, `a` and `:local:a`) is refused
  at write; an already stored one is refused at `/oauth2/authorize` (`invalid_scope`, generic
  description).

## 2.0.0-rc.67 - 2026-10-30

- Same server behaviour as 2.0.0-rc.66, which shipped without a Docker image (its CI run failed on a type name and on
  a timing-sensitive audit test). This release carries the image. Fixes: a type renamed, the audit test made robust to
  late audit writes; no API, configuration or data change. Cores running 2.0.0-rc.66 from source need no upgrade.

## 2.0.0-rc.66 - 2026-10-30

- **Account auto-deletion setting: `account.getAutoDeletion` / `account.setAutoDeletion`
  (`GET` / `PUT /{username}/account/auto-deletion`, personal token).** The holder of an account can
  have it deleted at a date (`mode: 'date'`, `date`: an ISO-8601 instant with an offset or `Z`; a
  date alone is refused) or after a period without use (`mode: 'inactivity'`, `inactivityDays`),
  set `mode: 'never'`, or follow the platform's policy again (`mode: 'default'`). Use is the latest
  use of the account's personal and app accesses, a delegate's included; shared accesses never
  count. `getAutoDeletion` answers `{ autoDeletion: { effective, setting, lastActivity, deadline,
  deleteAt, deadlineReason, nextReminderAt, remindersSent, blocked, mail, bounds, userOverride,
  allowUserOptOut, actions } }` (times in seconds), `setAutoDeletion` the same after the change.
  Arming a schedule or bringing the deletion nearer requires the account password (`password`,
  counted like a sign-in); clearing it or moving it later does not. A delegated session can read the
  setting but not change it. Refusals carry their own error ids: `auto-deletion-password-required`,
  `auto-deletion-wrong-password`, `auto-deletion-out-of-bounds`, `auto-deletion-opt-out-not-allowed`,
  `auto-deletion-override-not-allowed`, `auto-deletion-action-not-allowed`, `auto-deletion-no-email`
  (an account that cannot receive reminders needs `acknowledgeNoReminders: true`) and
  `auto-deletion-delegate-refused`. The `delete` action is offered only where the holder may delete
  the account themselves (`user-account.delete` lists `personalToken`); `transfer` is not offered
  yet, and a `transfer` object is refused (`invalid-parameters-format`) unless `action` is
  `transfer`. `service.info` advertises `features.autoDeletion` (`triggers`, `actions`, `reminderLeadDays`,
  `bounds`, `userOverride`, `allowUserOptOut`, `mailAvailable`); it is absent, and both methods
  answer `unavailable-method`, when `account.autoDeletion.enabled` is false. It is also absent when a
  holder could set nothing (no action offered, or `userOverride: false`) and no preset applies; the
  methods then stay callable. Operators set the
  policy in the per-core `account.autoDeletion` block (an optional inactivity preset
  `inactivity.defaultDays`, default none, the bounds a holder may choose, `userOverride`,
  `allowUserOptOut`, `date.minLeadDays`, the reminder schedule). Every change is confirmed by the
  new `account-deletion-scheduled` mail (switch `services.email.enabled.accountDeletionScheduled`,
  template key `accountDeletionScheduledTemplate`; links to `service.account`); a failed send never
  fails the change, and a confirmation that went out counts as the schedule's first notice.
- **Account auto-deletion sweep: reminders, then deletion.** Each core runs a sweep over its own
  accounts (first pass 10 minutes after boot, then every `account.autoDeletion.sweepIntervalMs`,
  default 6 h). With `account.autoDeletion.enabled: false` it schedules nothing and only completes
  account erasures left unfinished. An account whose schedule
  applies (its holder's setting, or the operator preset for a plain account with an email address)
  gets reminder mails before the deletion (`reminders.leadDays`, default 60, 30, 7 and 1 days; after
  downtime only the most imminent one) through the new `account-deletion-reminder` mail (switch
  `services.email.enabled.accountDeletionReminder`, template key `accountDeletionReminderTemplate`;
  links to `service.account` and its data export page). No account is deleted less than
  `reminders.minNoticeDays` (default 7) after its first notice for the current deadline: its first
  reminder when the schedule has reminders of its own (the setup confirmation alone does not stand
  for them, e.g. reminders only logged during a dry run: the most imminent one is sent first), else
  the confirmation; a deadline moved to another day by use of the account starts the notices over.
  A reminder that cannot be sent is retried at every pass and holds the deletion back. When the mail transport fails, the pass sends no
  more mail and logs one summary line (the mails go out at the next pass); a recipient the mail
  server refuses is logged once per account and lead. A reminder whose time comes in the pass where
  the account is due is not sent. With reminders switched off, an account under
  the preset is never deleted. When a preset is turned on or shortened, its clock starts that day
  for every account, so a dormant account always gets the whole reminder schedule. At the deadline
  the sweep checks the account's use once more and runs the deletion guards of `auth.delete`; the
  deletion is held, reported in `getAutoDeletion` as `blocked.reason`, when a guard refuses
  (`deletion-guard`, with `blocked.guard`: e.g. an account managing a delegated account that would
  be left without any way in), when a guard cannot answer (`guard-unavailable`: unlike
  `auth.delete`, the sweep fails closed), or when a deletion the holder chose needs self-deletion
  that `user-account.delete` no longer allows (`self-deletion-disabled`; the operator preset is
  not affected). The holder then gets the new `account-deletion-blocked` mail once (switch
  `services.email.enabled.accountDeletionBlocked`, template key `accountDeletionBlockedTemplate`;
  variables `BLOCKED_REASON`, `BLOCKED_DELEGATION`, `BLOCKED_SELF_DELETION`) and the sweep tries
  again at every pass. Otherwise it erases the account as `auth.delete` does, relationships torn
  down included. With `accessTracking.isActive: false` account use is not recorded: inactivity
  schedules are suspended (`blocked.reason: 'inactivity-unavailable'`, no reminder, no deletion,
  a boot warning says so) and start again from the day use is recorded again; date schedules run as
  set. Each erasure is logged at WARN before and after (username, user
  id, trigger `date` or `inactivity`, never an email address); with `audit.onUserDelete: keep` an
  audit row `account.autoDeletion.erase` is written in the account's trail first. An account
  erasure interrupted half-way (a failed step, a crash), by the sweep or by `DELETE /users/{username}`,
  is completed by a later pass once its record has been idle for 15 minutes; one erasure of an
  account runs at a time (`DELETE /users/{username}` answers `invalid-operation` while another is
  in progress), and a name the account held that another account took meanwhile is left alone. `account.autoDeletion.maxDeletionsPerPass`
  (default 20, 0 = no limit) caps the deletions of one pass, the rest wait for the next one;
  `account.autoDeletion.dryRun: true` logs the reminders and deletions a pass would make and sends,
  deletes and writes nothing. **Operators:** platforms whose mail templates were seeded before this
  release add the three new templates (`account-deletion-scheduled`, `account-deletion-reminder`,
  `account-deletion-blocked`, en and fr) with `bin/mail.js templates set`: the seeder only fills an
  empty platform database. A preset (`inactivity.defaultDays`) is a retention rule of the platform:
  state it in your privacy notice.
- **Boot warning on a core without SMTP names every mail class it stops.** In-process mail with no
  `services.email.smtp.host` was reported as stopping the welcome, password-reset,
  email-verification and MFA-change mails only; it now also names the external-id-release mail and
  the three auto-deletion mails (confirmation, reminder, on-hold), each unless switched off under
  `services.email.enabled`.

- **`auth.login` sets `lastUsed` on the personal access it issues.** A login was not recorded as
  use of that access: `lastUsed` (and the `lastAccess` of `system.getUserInfo`) only moved with the
  next call made with the token. A completed login now sets it. When MFA is active the login is not
  complete until `mfa.verify`, so `lastUsed` then moves with the first call made with the released
  token, as before.

### Operators

- **BREAKING (config).** A configuration that sets `dns.domain` but leaves `dnsLess.isActive` out
  now refuses to boot (with or without `core.url`), and `bin/check-config.js` reports it as a
  problem. Run `node bin/check-config.js` on your config before restarting on this release. Such a
  core was silently broken: it was treated as multi-core under the domain (without `core.url`, its
  own URL became `https://<core.id>.<dns.domain>`) and `/service/info` advertised
  `https://{username}.<domain>/`, `reg.<domain>` and `access.<domain>`, replacing the operator's
  own `service.*` URLs, while requests were routed path-style under the shipped default
  `dnsLess.isActive: true`. Set `dnsLess.isActive` explicitly: `false` for a multi-core deployment
  with per-user subdomains under the domain, `true` for a single core with path-style routing
  (`dnsLess.publicUrl` then sets its URLs). A DNSless multi-core member (`core.url` set) that also
  set `dns.domain` must remove `dns.domain` instead: `true` would make it a single core and `false`
  would switch its routing to subdomains. Configurations written by `bin/init.js` or `bootstrap`
  already set `dnsLess.isActive`. A DNSless multi-core member without `dns.domain` and a core
  without `dns.domain` are not affected.
- `bin/check-config.js` now reads the shipped defaults (`config/default-config.yml`) and the
  `NODE_ENV` base layer under the checked file, in boot's order: a key left to its default (for
  example `storages.base.engine`) is no longer reported missing. On a multi-core member that runs
  neither `dnsLess` nor the embedded DNS (user to core resolution served by a peer core's DNS or an
  external one), "Neither dnsLess.isActive nor dns.active is true" is now a warning; it stays a
  problem on a single core. A DNSless multi-core member (`core.url` set, as written by
  `bootstrap new-core --url`) no longer needs `dnsLess.publicUrl`. An empty PostgreSQL password is
  a warning (boot accepts it).
- `bin/check-config.js`: with `services.email.enabled: true` (a plain boolean) and no
  `auth.emailVerificationPageURL`, check-config now reports a warning, as boot does, instead of a
  problem. Only an explicit `services.email.enabled.verifyEmail: true` makes the page URL required.

### Added

- **Per-account cap on aliases: `accesses.maxAliasesPerAccount` (default `1000`).** An account
  could mint an unbounded number of `randomAlias` aliases, each one a platform-wide routing name
  held until its access is deleted (an expired access keeps its alias). Once the account holds that
  many aliases (its `r-` access aliases plus its former usernames), `accesses.create` with
  `randomAlias` answers `400 invalid-operation` (the message names the setting); a create without
  `randomAlias` is not affected. Deleting accesses the account no longer uses frees their aliases.
- **Sign-in with a former username.** After a username change, `auth.login` with the former
  username in the credentials answered `400 invalid-operation` ("The username in the path does not
  match that of the credentials"), under either path. A name the account holds as a former
  username now signs in like the current one (the session and `apiEndpoint` carry the current
  username). The alias minted for an access (`r-` + 8 characters) is not a sign-in name (a
  username that merely starts with `r-` is one like any other), and a username of another account
  still answers `400 invalid-operation`.
- **`account.changeUsername` result: `warnings`.** A few steps of a username change do not undo it
  when they fail, and were only logged: the move of the breach-scope index rows of the accesses,
  the move of the HF series kept under a former username, the move of the webhooks. The result now
  carries `warnings`, an array of `{ step, message }` (`step`: `access-index`, `hf-series`,
  `webhooks`), always present and empty when every step completed (like the other fields of this
  result, a client can read it without testing for its presence). The change itself stands.

### Fixed

- **Backup and restore keep the account aliases.** The aliases of an account (those of its
  `randomAlias` accesses and its former usernames) were not backed up: after a restore the aliased
  accesses and the endpoints under a former username answered `404 unknown-resource`, and a former
  username was free for a new registration. The backup manifest now lists each account's aliases
  and the restore reserves them again; an alias another account or core took meanwhile stays with
  its holder and is reported (`Aliases: ... held by another account or core`). Backups written
  before list none.
- **`account.changeUsername` refuses a name taken while the change runs, and writes nothing.** The
  availability check ran before the writes, which could not refuse: a name registered (or taken as
  an alias) by another account of the same core in between was overwritten in the platform rows,
  and the change then failed with `500`, leaving both accounts inconsistent. The change now holds
  the current username as an alias first, and the local rename and the alias check refuse a taken
  name (`409 item-already-exists`) before anything else is written. When the current username
  cannot be kept as an alias the change is refused (`400 invalid-operation`) instead of going on
  with the former name unprotected.
- **Concurrent username changes of one account: one applies.** Two changes sent at once could both
  pass the change limit and both apply (the counter then exceeded the limit). The second one now
  answers `400 invalid-operation`, and the change is counted once.
- **Deleting an access releases the alias of an access created through it during the deletion.**
  The final pass that deletes such accesses left their alias reserved and routing to the account.
- **The account-changed notification of a username change is sent under the new name too**, so
  sockets opened after the change receive it (before: only under the former name).
- **HF series survive a username change.** Series are kept under a namespace named after the
  username, which the change did not move: points stored before it were no longer returned under
  either name, and new points started a second namespace. The change now moves the account's
  series under the new name (PostgreSQL, SQLite and InfluxDB series storage), merging any left
  under a former name by an earlier change, and HF workers forget the series credentials they
  cached for the former name. Accounts renamed before this release get their earlier series back
  when the operator runs `node bin/gather-former-series.js` once (or at their next username
  change); they are still erased with the account. The backup now exports the series under every
  former username too, and the restore writes them under the username.
- **Sockets opened before a username change are disconnected** (`io server disconnect`) instead of
  staying open and silent: they listened under the former name while notifications are sent under
  the new one. The client reconnects, by either name, and is notified again.
- **Single core with its own DNS: aliases and changed usernames resolve.** The name -> core row the
  embedded DNS answers from was written for registered usernames only on a single core: a
  `randomAlias` endpoint (`https://r-xxxxxxxx.<domain>/`) and the new name after a username change
  answered `NXDOMAIN`. Both now get the row (released with the alias). Aliases minted and names
  taken by a change on a single core before this release lack it until the operator runs
  `node bin/reconcile-user-cores.js` once (it now applies on a single core too).
- **A refused `accesses.create` keeps no alias.** With `randomAlias`, the alias was reserved before
  the request's checks (negative `expireAfter`, account-stream rules, a token already in use, ...):
  a refused request left an alias routing to the account until its erasure. The alias is now
  reserved after every check and given back when the access cannot be stored.
- **A username change that fails part way is undone.** A storage failure after the availability
  gates (platform rows, account field) left the account split between its former and new name;
  the change now undoes each step it made and answers `500 unexpected-error`, the account whole
  under its former name and the new name free.
- **Config: custom account streams may not be named `username` or `usernameChangeCount`.** The
  server keeps account fields of these names itself; a custom stream of that name would expose
  them as events (to an aliased access too). Such a config is refused at boot.

- **`accesses.create` and `accesses.update` refuse two permissions on the same stream.** An access
  holds one level per stream, so a second entry for a stream (in any spelling: `a` and `:local:a`,
  `*` and `:local:*`) silently replaced the first one, the kept level depending on the order: the
  access stored and listed both entries but applied only the last. Such a request now answers `400
  invalid-request-structure` naming the stream; give each stream a single level. Accesses already
  stored with duplicates keep their current behaviour (the last entry applies). A client that
  reads such an access and writes its `permissions` back unchanged (`accesses.update`) now gets the
  `400`: it must keep one entry per stream (the last one is the level in force).

- **OAuth: re-authorizing an app at another level on a stream merges per stream.** When a user
  consents again to an app that already holds a consent grant, the new consent is joined into the
  grant stream by stream: a stream granted at `read` and now consented at `contribute` holds
  `contribute` (one entry, one new version of the grant); a consent at the level already granted
  changes nothing. Before, the grant stored a second entry for the stream and applied only the last
  one, so a re-consent at `create-only` on a stream granted `read` silently replaced `read`. A
  consent asking `create-only` on a stream granted `read`, or `read` on a stream granted
  `create-only`, is now refused with `400 invalid_scope` at `POST /oauth2/authorize/accept`
  ("conflicting permission level on a requested resource", naming the stream and both levels): no
  level grants exactly both, and `contribute`, the level covering both, would add `update`, which
  neither consent gave. The grant is left unchanged, no token is issued, and the refusal is audited
  (`oauth.consent.refused`, reason `permission-level-conflict`). An app needing both should ask for
  `contribute`. A grant stored with two entries for one stream is written back with one (the last)
  on its next re-authorization. `grantedPermissions` naming one stream twice (in any spelling) is
  refused with `400 invalid_scope`.

- **OAuth: a refreshed token keeps a stream the user narrowed, at the narrowed level, and carries
  the grant's restrictions.** A refresh mints the new token from what both the token's own consent
  and the app's consent grant still allow, stream by stream. A stream the user narrowed on the
  grant (for example from `contribute` to `read`) is now kept at the narrowed level; before, it was
  dropped from the refreshed token, and a token left with no stream was refused (`invalid_grant`).
  A stream whose two levels share no level (`read` on the token, `create-only` on the grant) is
  held at `none` (an exclusion mask); a token left with no stream (exclusion masks do not count) is
  still refused with `invalid_grant`. A restriction added to the grant after the token was issued
  (for example `{ feature: 'webhooks', setting: 'forbidden' }`) now reaches the refreshed token;
  before, it never did. A narrowing the user made on the grant below a stream the token holds (an
  exclusion mask, or a `create-only` entry, on a child stream) now reaches the refreshed token, at
  what the two levels leave (`none` for a `create-only` child under a `read` stream); and a child stream the token holds at a narrower level than its parent
  keeps that level when the grant no longer lists it. Before, both were left out of the refreshed
  token, which then reached the child through its parent.

### Documentation

- `auth.usernameChangeLimit` (default `2`, `0` disables the change) is declared in
  `default-config.yml` and in the install wizard's optional settings.

## 2.0.0-rc.65 - 2026-10-29

### BREAKING and security

- **BREAKING (security): account fields are written by the personal access only.** An app or
  shared access could be granted `contribute` on a visible account stream (`:_system:language`,
  `:system:<field>`), and through a consent whose offer came from a third party (an app access
  request, a consent offer between accounts, an OAuth authorization) it then rewrote that account
  field with `events.create` / `events.update`. Every access other than the personal one is now
  limited to `read` (or `none`) on account streams:
  - `accesses.create` and `accesses.update` refuse `contribute`, `manage` and `create-only` on an
    account stream with `400 invalid-operation` (error message: account streams can only be
    granted at the `read` or `none` level; `data.param` names the stream), whoever creates the
    access. An app access request asking for such a level fails the same way; an OAuth
    authorization asking for it is refused at the consent accept (next point).
  - Accepting a consent offer, or a collector's scope request, now applies the same account-stream
    rules as `accesses.create`: a granted set holding such a level, a hidden account stream (for
    example `:_system:invitationToken`, which an offer could previously have granted at `read`), an
    unknown account stream, or the account root above `read` fails with
    `cmc-offer-invalid-permissions` and nothing is granted. When the offer allows choosing, leaving
    that entry out still succeeds (a consent grants an offered entry as offered: it cannot lower it
    to `read`).
  - An access already stored with such a level keeps reading the field, but its `events.create` /
    `events.update` / attachment writes on account streams are refused with `403 forbidden`.
  - For app and shared accesses, a write on the email field answered `400 invalid-operation` (with
    an email-specific message); it now answers `403 forbidden`, like every other account field.

  Apps that set account fields (the language, platform-defined fields) for the user must ask for
  `read` only and let the user change those fields with a personal session (the account app or
  `account.update`).

- **Security: a consent refused for its permissions is final.** A consent accept or a collector's
  scope update refused with `cmc-offer-invalid-permissions`, `cmc-granted-permissions-not-subset`
  or `cmc-insufficient-permissions` was queued for retry like a delivery failure, and the retry ran
  without the checks that depend on the accepting access: a consent reported as failed could
  complete about a second later and mint the grant. These refusals are no longer retried, and the
  account-stream rules of the accept and the scope update run on every attempt.

### Fixed

- **`events.get` with `includeDeletions` no longer returns the deletion records of internal
  streams to a non-personal access reading the whole store.** With `versioning.deletionMode:
  keep-everything`, an app access with `*` read skipped the read check applied to deletion records
  and received the records of hidden account, emails and plugin-internal streams, which a `*` grant
  does not reach for live events. Every access but the personal one now gets only the records it
  could read as live events; records that keep no streams are still returned to an access reading
  the whole store, as before. The filter applies after `limit` and `skip`, so a page can now hold
  fewer records than `limit`, or none: a sync client must not treat a short page as the end of the
  listing.

- **`streams.get` with `includeDeletionsSince` no longer returns the deletion records of internal
  streams to a non-personal access.** An app access with `*` read received the records of deleted
  plugin-internal streams (for instance the per-link streams removed when a capability is cleaned
  up), whose ids name internal objects. Only the personal access gets those records now.

- **OAuth: a token minted right after an operator revoke of its client is no longer refused as
  revoked.** The revoke records its time in milliseconds and refuses every session access of the
  client created before it, but the accesses minted by the `refresh_token` and
  `client_credentials` grants carried a creation time rounded down to the second. A client
  revoked, re-registered and issued a token within the same second got a token that was born
  dead (`403 invalid-access-token`, "The application access has been revoked."). These accesses
  now carry a millisecond creation time, like every other access. Tokens minted before the revoke
  stay refused.

- **OAuth: the refresh grant refuses a consent data-grant that expired less than a second ago.**
  Its expiry was compared with the current time rounded down to the second, so a grant stayed
  usable for refresh up to one second past its `expires`. It now answers `invalid_grant` as soon
  as the grant has expired. The authorization-code exchange applies the same exact comparison to
  the access it hands back.

- **SQLite engine: `events.getOne` no longer serves a history version by its own storage id.**
  With versioning on (`versioning.forceKeepHistory`), each earlier version of an event is stored
  under an id of its own. The API never returns that id, but asking for it on the SQLite engine
  answered with the stored version (its `headId` included), where the PostgreSQL engine answers
  `404 unknown-resource`. The SQLite engine now answers `unknown-resource` too, for reads and
  updates; history stays available through `includeHistory` on the head event.

## 2.0.0-rc.64 - 2026-10-29

- **Security: withdrawing an OAuth consent revokes the app's live tokens at once.** Deleting the
  consent data-grant of an OAuth client (from the account app, `accesses.delete`, or a revoke from
  the client) killed the refresh chain but left the client's current session accesses
  (`oauth:<clientId>`) valid until their own expiry (`oauth.accessTokenTTL`, one hour by default).
  They are now deleted with the grant, together with the accesses they created, and reported in
  the response's `relatedDeletions`. A session access minted from now on names its grant in
  `clientData.oauth.dataGrantId`; like `clientData.dpop`, that key cannot be changed or removed
  through `accesses.update` (`403`). Sessions minted before the upgrade carry no link and still
  expire on their own (one hour at most). Refresh-token reuse now revokes the chain through the
  same teardown as `accesses.delete`, so aliases are released, credentials scrubbed from the
  deletion records and running webhooks stopped there too.

- **Security: `events.getOne` with `includeHistory` no longer returns versions the access cannot
  read.** Each earlier version was returned as stored, without the read check applied to the event
  itself: an event moved out of a stream the access cannot read (or out of a `none` stream) still
  showed its earlier content and stream ids in `history`. Every version now goes through the same
  check as the head event (forbidden, internal and hidden streams, forced streams, readable
  streams); a version that fails it is left out of `history`.

### Fixed

- **SQLite engine: `events.get` no longer fails when an excluded subtree holds more than about 250
  streams.** An excluded stream is expanded to all its descendants, and each one became a separate
  `NOT` term of the full-text query; past 255 terms SQLite refused the query ("fts5 expression tree
  is too large") and the request ended with a dropped connection instead of events. This hit
  queries naming such a subtree in `not`, and every read of an account whose plugin-internal
  streams (excluded from every client read) had grown past that size, e.g. many CMC capabilities.
  The excluded ids are now one `NOT (a OR b OR ...)` group. PostgreSQL was not affected.
- **SQLite engine: stream ids are escaped in the full-text query.** A quote in a stream id was
  pasted into the query as is. Ids reaching it are those of existing, accessible streams, and stream
  creation does not produce quotes, so this is hardening.

- **`/oauth2/token` accepts a client identified by HTTP Basic alone.** A confidential client
  authenticating with `client_secret_basic` was refused (`400 invalid_request`, "client_id is
  required") unless it repeated `client_id` in the form body, on the code exchange and on refresh.
  RFC 6749 lets the Authorization header identify the client: `client_id` in the body is now
  optional then. A body `client_id` that differs from the Basic one is still refused
  (`401 invalid_client`).

- **`events.get` with `includeDeletions` no longer returns the deletion record of an event sitting
  in a stream withheld from the access.** With `versioning.deletionMode: keep-everything` (the only
  mode where a deletion record keeps its streams), an access that does not read the whole store got
  the records with at least one readable stream, even when another of their streams was `none` or
  `create-only` for it. A record is now returned only when its event would have been readable while
  live (the same rule as `events.getOne`: no stream withheld, forced streams honoured).

- **Notification scopes match `class/*` event types as `events.get` does.** A socket.io
  subscription or webhook scope with `types: ['mass/*']` was accepted but compared the types
  exactly, so it never matched a `mass/kg` event while `events.get` with the same filter returns
  it. A `class/*` entry in an events scope now matches every type of that class (`mass/kg`,
  `mass/lb`, not `massive/kg`); other entries still match exactly. `accesses` scopes, where
  `types` lists access types, are unchanged.

- **A streamed answer (`events.get`, `streams.delete` with its updated events) whose storage fails before
  the first item answers a JSON error instead of dropping the connection.** A storage query can
  fail only when its first row is read (the SQLite engine raises query errors there), which is
  after the method has handed its result to the response: the client got a `socket hang up` with
  no error id, and only the server log had the cause. Such a failure now answers `500
  unexpected-error` (or the API error raised), and is logged and audited as a failed call. A failure
  after part of the answer was sent still cuts the connection, the only signal left once the `200`
  is on the wire; it is now audited as a failed call instead of a successful one.

## 2.0.0-rc.63 - 2026-10-28

- **`streams.create` keeps a valid predefined id as given.** An id made only of lowercase letters,
  digits and dashes (1 to 100 characters) was still slugified, which changed some valid ids: a
  double dash was collapsed (`a--b` was stored as `a-b`) and leading or trailing dashes were
  dropped, so a client computing its stream ids could not find the stream it had created. Such an
  id is now stored exactly as sent. An id with other characters is still slugified as before
  (`pas encodé de bleu!` becomes `pas-encode-de-bleu`). Note: re-sending such an id (e.g. `a--b`)
  now creates that stream instead of answering `409` because the normalised `a-b` existed.
- **`accesses.update` creates a missing stream from a permission's `defaultName`, as
  `accesses.create` does.** When a personal access updates an access with a stream permission
  carrying `defaultName` and that stream does not exist, the stream is created with that name at
  the root of its store (or untrashed if it is trashed); a local id must then be a valid creation
  id (otherwise `400 invalid-request-structure`). Before, `defaultName` was accepted and dropped.
  Unchanged, now documented: on both create and update, a permission without `defaultName` may
  name a stream that does not exist yet; it is stored as is and applies once a stream with that id
  is created.
- **A permission's `defaultName` no longer creates a stream with a reserved id.** Creating the
  stream named by a permission skipped the reserved-id check of `streams.create`, so `null`,
  `constructor` and similar ids could be created that way. `accesses.create` and `accesses.update`
  now answer `400 invalid-item-id` for them, as `streams.create` does.
- **CMC: the revoke notices of an account being deleted are now queued and re-sent.** Deleting an
  account sends a `consent/revoke-cmc` notice to every counterparty; one whose core could not be
  reached during the deletion (network error, timeout, 5xx, 408 / 429) was logged and lost, so the
  counterparty kept the relationship as active after the erasure. Such a notice is now held in a
  core-level outbox that outlives the account and re-sent by the retry loop on the schedule of any
  other revoke notice (1, 5 and 25 minutes, about 2 hours, then every 6 hours; 8 re-sends over
  about 27 hours, then `failed-permanent` for the operator, kept 30 days without its token). The
  deletion itself still does not wait for the other cores. A re-sent notice answered `403
  invalid-access-token` (the counterparty already deleted the access it is sent through) is
  settled. Nothing is queued when `cmc.retryLoop.enabled` is false.
- **CMC: a revoke notice answered `403 invalid-access-token` counts as delivered on every path.**
  That answer means the counterparty already deleted the access the notice is sent through (it
  revoked first). A revoke trigger (`consent/revoke-cmc`) now reports `peerNotified: true` with no
  `deliveryFailure` instead of `peerNotified: false` with `deliveryFailure: { reason: 'http-4xx',
  status: 403 }`; `accesses.delete` no longer logs the counterparty as "NOT notified"; and a queued
  revoke notice is marked `succeeded` (`settledReason: 'peer-access-gone'`) instead of
  `failed-permanent`. Any other 4xx, including `403 forbidden` (an expired access), is still a
  failure.
- **A mail address the SMTP server rejects now answers `400`, not `500`, where the address is the
  caller's own input.** The registration email code (`POST /reg/email-challenge`) and the
  verification resend (`PUT /{username}/account` with `emails.resend`) answered `500
  unexpected-error` when the in-process SMTP transport refused the recipient permanently (a 5xx
  reply to `RCPT TO`, e.g. an unknown domain or mailbox). They now answer `400
  invalid-parameters-format` with `data: { email, reason: 'recipient-rejected' }`; the SMTP
  server's reply stays in the server log (once, at warn), never in the answer. Unchanged: a
  temporary deferral (a 4xx reply, e.g. greylisting) and transport failures still answer the
  generic `500` mail error, and the password reset keeps the generic `500` for every mail failure,
  so its answer says nothing about the account's address.
- **CMC: an accept that fails for good no longer leaves its data grant behind.** Accepting mints
  the data grant on the accepter's account before the accept is delivered, and keeps it while
  the delivery is retried (5xx, network error, timeout, 408 / 429). When the accept's retry
  record ends `failed-permanent` (attempts exhausted, a later attempt failing for good, or retired
  as `cmc-retry-stale`), the relationship never formed, yet the grant stayed until the account
  owner deleted it. The retry loop now deletes it (the access whose `clientData.cmc.acceptEventId`
  is the accept's id), unless the trigger says the accept completed or the grant already carries
  the requester's back-channel (`clientData.cmc.backChannelApiEndpoint`: an earlier delivery did
  arrive, only its answer was lost). A 4xx or a refused destination already rolled the grant back;
  unchanged.
- **CMC: a retried accept that the requester already took completes instead of deleting the live
  grant.** When an accept's answer was lost (a timeout) after the requester had taken it, the
  retry was refused with `cmc-capability-consumed` or `cmc-capability-already-accepted-by-you`, and
  the accept rolled back its data grant although the requester had formed the relationship (its
  back-channel had arrived on that grant). A grant carrying the back-channel now means the
  relationship stands: the retried accept completes and the grant is kept.

## 2.0.0-rc.62 - 2026-10-27

- **Multi-core registration: a refusal from the core the registration is forwarded to now reaches
  the client with its own status.** A `POST /users` that the landing core forwards to another core
  answered `500 unexpected-error` whenever that core refused it (e.g. `409 item-already-exists`
  for a taken username, `409 external-id-already-claimed`); a refusal (a 4xx other than 401 and
  403, answered with an API error) now reaches the client with the target core's status, error id,
  message and `data`. A forward the target does not accept (401, 403), a 4xx that is not an API
  error (e.g. a proxy's page), a 5xx from the target, or a target that cannot be reached answers
  `503 cross-core-registration-failed`, and the target's answer or the network cause is logged on
  the landing core (at warn), never returned to the client.

## 2.0.0-rc.61 - 2026-10-27

- **CMC: a refusal answered by the capability itself now fails with its typed id, and is not
  retried.** A `consent/refuse-cmc` trigger whose delivery the requester's core refuses with a
  4xx used to fail with `failure.reason: 'cmc-handler-delivery-failed'` and was re-sent by the
  retry loop up to six more times. It now fails as an accept does: `cmc-capability-consumed`,
  `cmc-capability-invalidated` or `cmc-capability-already-accepted-by-you` when the capability
  refused it, `cmc-handler-delivery-rejected` for any other 4xx, with `failure.detail: { status,
  body }` (the peer's answer). Both are permanent: the refusal is sent once. A 5xx, timeout or
  network error is still `cmc-handler-delivery-failed` and retried; a destination refused before
  sending (`cmc-handler-destination-refused`) is unchanged.
- **CMC: a peer answering 408 or 429 is retried, no earlier than its `Retry-After`.** Every 4xx
  used to be permanent, so a counterparty behind a rate-limiting or slow proxy lost an accept,
  refusal, chat, system message, revoke notice or member-access deletion for good. A 408 or 429
  is now a retryable failure for every delivery kind: `failure.reason:
  'cmc-handler-delivery-failed'` with `failure.detail.reason` (accept, refusal) or
  `failure.detail.peerReason` (chat, system) `'http-retry-later'`, plus `retryAfterMs` when the
  peer sent a `Retry-After` (seconds or HTTP-date). The retry queue schedules the next attempt
  no earlier than that, never earlier than its normal backoff, and caps the wait at 10 minutes
  for a trigger and 30 minutes for a queued revoke notice. A revoke notice answered 408 or 429
  skips the remaining in-request attempts and is queued at once. A member-access deletion left
  by such an answer is a residual with reason `http-retry-later`; a member-access mint answered
  408 or 429 fails with `cmc-member-access-peer-unreachable` (was
  `cmc-member-access-peer-rejected`), with `failure.detail.retryAfterMs` when the patient core
  sent a `Retry-After`, so the member app knows when to ask again. Every other 4xx stays permanent, including a capability's
  typed refusal of an accept or refusal. A 503 (already retried) now also honours its
  `Retry-After` the same way (`failure.detail.retryAfterMs`, reason still `http-5xx`), and a revoke
  notice answered 503 with a `Retry-After` is queued at once instead of retried within the request.
- **Register host: `GET /apps`, `GET /apps/{appid}` and `POST /access/invitationtoken/check`
  answered 404 on `reg.<domain>`** (the request fell through to the user route); they are now
  served there as documented, and still at the root of a core.

## 2.0.0-rc.60 - 2026-10-26

- **External ids: releasing an id claimed by the wrong account.** `POST /system/admin/ext-id/release
  { namespace, blindedValue, reason }` (admin key): on the core that holds the id, the id is
  released from the account holding it and the answer is `{ released: true, notified: 'mail' |
  'audit-only' }`, never naming the account (`404` when no account holds it). The account's own
  audit trail gets an `account.externalIds.adminRelease` entry (namespace and reason, never the
  value), and the account is told by the new `external-id-released` mail when mail is configured
  (`services.email.enabled.externalIdReleased`, template `externalIdReleasedTemplate`; variables
  `USERNAME`, `NAMESPACE_LABEL`, `REASON`). A failed mail never undoes the release. Sent to a core
  that does not hold the id: `307` to the core that does (`{ server }`). Deployments seeded before
  this release add the template with `bin/mail.js templates set`.
- **External ids: per-user backup and core rename.** The per-user backup of `bin/backup.js` carries
  the account's linked ids (namespace, blinded value, claim date); a restore links them again on
  the restoring core, and an id another account holds by then stays with it (counted `lost` in the
  restore report). Renaming a core (`/reg/admin/servers/:src/rename/:dst`) moves its external-id
  index rows; the answer gains `externalIds` (the number moved).

## 2.0.0-rc.59 - 2026-10-26

- **External ids: forced mode.** `externalId.mode: 'forced'` (or a namespace whose `defaultMode` is
  `forced`) is now accepted on `POST /reg/access` and `POST /users` (it answered
  `forced-mode-not-available` until now). On an auth request in forced mode, only the account that
  holds the id receives the credential: at `ACCEPTED` the server checks that the posted token is
  an app access of the posted `username` (on that account's own core) and that this account holds
  the id; otherwise `400 external-id-mismatch`, `data: { namespace, reason: 'token-invalid' |
  'not-holder' }` (`not-holder` also when nobody holds the id: the auth request never claims),
  and the request stays `NEED_SIGNIN` so the page can sign in as the holder. A check that cannot be
  performed answers `503 external-id-check-unavailable` (`data.reason`), never a pass. A forced
  request refuses the page-created hand-off (`handoff`, post the token inline; the server still
  converts it when the request asked for `credentialHandoff`) and `externalIdDeclined`
  (`400 invalid-parameters`). `not-holder` refusals count in the per-address budget of the
  external-id lookups (`429 too-many-attempts`). Registration in forced mode: an id held by any
  account refuses it with `409 external-id-already-claimed` (`reason: 'value-taken'`) before
  anything is reserved; an id nobody holds is linked (`externalIdLinked: true`). Admin, core to
  core: `POST /system/ext-id/holds { username, namespace, blindedValue }` answers
  `{ holds: boolean }` for an account of that core (404 for another), admin key, not audited.

- **CMC / delegation identity host on a dnsLess core configured with `core.url` only.** The host
  a core presents to counterparties (CMC relationships, delegations, OAuth revoke notices) now
  falls back to the host of `core:url` before `localhost` when neither `dns.domain` nor a
  `service` block (derived from `dnsLess.publicUrl`) is configured. Such a core used to present
  itself as `localhost`, which broke cross-core relationships. Compatibility: peers match
  relationships on this host, so a deployment that ran in that configuration (already reported
  invalid by `check-config`) presents a new host after the upgrade; relationships stamped with
  `localhost` before it did not work across cores in the first place. Every valid configuration
  resolves to the same host as before.
- **Security: dependencies.** `nodemailer` 10.2.1 (GHSA-8c8m-p3m8-cjg8, GHSA-m943-m63m-w62w,
  GHSA-85x2-q946-cp5h: address-parser flaws that could turn display text into a recipient),
  lockfile only.
- `unknown-resource` messages without an id no longer end with a space (`Unknown external id`,
  was `Unknown external id `). The error id and status are unchanged.

## 2.0.0-rc.58 - 2026-10-26

- **Native installs: replacing the bundled rqlite.** `storages/engines/rqlite/scripts/setup` no
  longer moves an older `rqlited` left at `var-pryv/rqlite-bin/` (installs that predate
  2.0.0-rc.1, when the binary lived there) into `bin-ext/`: only a binary of the pinned version is
  moved; any other is renamed aside with its `rqlite` / `rqbench` companions
  (`<name>.<version>-not-migrated`) and the pinned version is downloaded. Until now, following
  INSTALL.md (remove `bin-ext/rqlited`, re-run the script) on such a host installed that older
  binary, and an rqlite 9 cannot open a 10.x data directory: the core did not start and the
  directory had to be restored from a backup. INSTALL.md now also describes checking the new
  binary before stopping the core.
- **External ids: one account per record id, platform-wide.** A service that knows a third-party
  record id (an EHR patient id, for example) sends a blinded value `HMAC(K_namespace, id)` it
  computes with its own key; the platform never sees the id or the key. Admin:
  `GET|PUT|DELETE /system/admin/ext-id-ns/<namespace>` and `GET /system/admin/ext-id-ns` (label,
  default mode; the salt is server-generated and never returned; `DELETE` answers
  `409 external-id-namespace-in-use` while ids are linked, unless `?force=true`). Account, personal
  token only: `POST /<username>/account/external-ids { namespace, blindedValue }`
  (`account.externalIds.claim`: 201 linked, 200 already linked), `GET` (`.list`: namespaces and
  claim dates, never a value), `PUT .../external-ids/<namespace> { blindedValue }` (`.replace`),
  `DELETE .../external-ids/<namespace>` (`.release`). One id per account per namespace; a second
  account (on any core) gets `409 external-id-already-claimed` with `data.reason: 'value-taken'`,
  the same account a second id `'namespace-taken'`; the error never says which account holds it.
  Lookup without credentials: `POST /reg/ext-id/cores { namespace, blindedValue }` answers
  `{ server }` (the core holding the id) or 404, unknown namespace and unclaimed id alike. Lookups
  and refused claims share a per-address budget (10 per minute): past it `429 too-many-attempts`
  with `Retry-After`. The blinded value is base64url, 16 to 64 bytes, never echoed in an error
  and never logged. Deleting an account releases its ids at once.
- **External ids in the sign-in and registration flows (hint mode).** `POST /reg/access` accepts
  `externalId: { namespace, blindedValue, mode? }` (`mode` defaults to the namespace's default;
  `forced` is refused for now with `invalid-parameters-format`, `data.reason:
  'forced-mode-not-available'`); the 201 echoes `externalId: { namespace, mode }` without the
  value; the pending poll gives the auth page `externalId: { namespace, label, blindedValue,
  mode }`. The request never links by itself: the auth page asks the user and links through
  `account.externalIds.claim`; an `ACCEPTED` post may carry `externalIdDeclined: true` (only on a
  request with an external id), and the accepted body then carries it too. `POST /users` accepts
  the same `externalId`: an id nobody holds is linked to the new account, one already held leaves
  it unlinked; the answer says which (`externalIdLinked: true | false`). A refused external id
  refuses the registration before anything is reserved.
- Cross-account messaging: on a `consent/revoke-cmc` arriving in `:_cmc:inbox`, the `superseded`
  flag and the other fields the receiving server owns (`backChannelAccessId`, `dataGrantAccessId`,
  `revokedAccessIds`) are now always written by that server from its own decision, never taken
  from the sender. A value the sender puts there is dropped at the inbox write; a revoke that was
  acted upon is stored without `superseded`, and a notice the receiver dropped as stale carries
  `superseded` alone (no access ids, no revoked ids). Before, a sender could mark its own revoke
  `superseded`, and apps then presented a torn-down relationship as still live.
- **Security: dependencies.** `body-parser` 1.20.9 (GHSA-27r3-jxmh-p828, denial of service through
  trailing bytes after a compressed request body), `multer` 2.5.0 (GHSA-q7qp-rjg7-q26m, denial of
  service through a pending upload filter after the request is torn down), `undici` 6.29.1 via the
  mail templates (GHSA-4qv8-2p9j-2685, GHSA-xjj6-f33q-929c), `fast-uri` 3.1.9 (four moderate URI
  parsing advisories). Lockfile only.

## 2.0.0-rc.57 - 2026-10-23

> **Upgrade advice for operators.** This release moves the runtime to Node.js 24.22.1, which carries
> the Node.js security release of 2026-10-21. We recommend it for every deployment. Docker: pull
> the new image. Native installs: upgrade Node to 24.22.1 or later and run `npm rebuild` (see
> INSTALL.md "Node major bumps"); a native host can take the Node upgrade before this release, the
> previous release runs on 24.22.1 too.

Security release, runtime only: no API change since 2.0.0-rc.56.

- **Security: Node.js 24.22.1.** The Docker image moves from Node 24.18.1 to 24.22.1, which carries
  the Node.js security release of 2026-10-21 (four high-severity fixes: an out-of-bounds write in
  the Brotli decoder that can lead to remote code execution, two TLS certificate hostname check
  bypasses, `dns.resolve` truncating names at a NUL character). The server decodes the responses of
  its outbound HTTP calls (cross-account messaging counterparties and webhook targets among them),
  so the Brotli flaw is reachable. `engines.node` is now `>=24.22.1 <25.0.0`; the server warns at
  boot and `bin/check-config.js` reports a problem on an older Node. Native installs: upgrade Node
  to 24.22.1 or later and run `npm rebuild` (a host held on 24.18.1 per the earlier advice must be
  released first, see INSTALL.md "Node major bumps"). The SQLite abort on Node 24.19 to 24.21
  (nodejs/node#65446) does not occur on 24.22.1
  ([#162](https://github.com/pryv/open-pryv.io/issues/162)).
- Dependencies: `follow-redirects` 1.16.1 (GHSA-8r9p-f939-6h3c, GHSA-q3jh-wrc6-jgq8; reached
  through the ACME client).
- Event types: the bundled catalogue follows the published 1.3.2 (descriptions of
  `consent/invalidate-link-cmc` and `consent/revoke-cmc` only; validation unchanged).

## 2.0.0-rc.56 - 2026-10-16

> **Upgrade advice for operators.** This release closes authorization gaps in the cross-account
> messaging (CMC) and account-delegation namespaces and in the account-field checks. Upgrading is
> the fix, and we recommend it for every deployment.
>
> If you run **2.0.0-rc.53, rc.54 or rc.55** and cannot upgrade right away, set
> `cmc.retryLoop.enabled: false` in the core's configuration and restart until you do. This
> stops the retry of failed consent deliveries and the sweep of expired group memberships: a
> delivery that fails while the setting is off is not retried later, and member accesses then
> end at their own expiry. Set it back to its default (`true`) after the upgrade.
>
> This setting covers only the retry-queue part. The other fixes in this release (the
> reserved-region and account-field checks, the counterparty destination guard, stream moves) have
> no configuration workaround: they need the upgrade.

Security release. Every guard now judges the canonical spelling of a store-prefixed stream id
(plugin-managed CMC and delegation regions, account fields, access permissions); the CMC retry
worker processes only records the server wrote; calls to a counterparty are refused when they
would reach a private or reserved address; moving a stream needs manage rights on its whole
subtree. Also: a requester can withdraw an open single-use invite (issue 160), usernames and
platform DNS names share one namespace, and access deletion records can be purged after a
retention period.

- Access deletion records (operators): new per-core setting
  `accesses.deletionRecords.retentionDays` (default 0 = kept until the account is deleted). Above 0,
  the master removes, once a day, the deletion records of accesses deleted more than that many days
  ago (`accesses.get` with `includeDeletions` no longer lists them), with the rows of their earlier
  versions and their access-index rows (whatever `audit.onUserDelete` says). Past it, an audit page
  or an event's author shows such an access by id only, and `/system/accesses/:accessId` no longer
  resolves it for breach scoping; choose the retention with that in mind (data minimisation against
  attribution). A value that is not a number of days stops the boot.
- Usernames and the platform's DNS names no longer collide. Registration, the username check
  (`/reg/<username>/check_username`), the username change, admin pre-registration and delegated
  account creation refuse a name equal to a core id, a `dns.staticEntries` key or a runtime DNS
  record (`/reg/records`, `bin/dns-records.js`), as they already refused hosted-site names: these
  names are answered before usernames, so such an account was unreachable at
  `<username>.<domain>`. Conversely, a NEW runtime DNS record (`POST /reg/records` answers
  `409 item-already-exists`, `bin/dns-records.js load` stops) or a NEW core id
  (`bin/bootstrap.js new-core`) under an existing account's name is refused; existing records can
  still be updated. Existing accounts keep working; restoring one from a backup under such a name
  is refused, as it already was for hosted-site names (the account would be unreachable at
  `<username>.<domain>`). The username check reads these names at most every 10 seconds.
- **Security.** `streams.update` with a new `parentId` (moving a stream) by a non-personal access
  needs manage rights on every stream of the moved subtree (the stream and all its descendants,
  trashed ones included), in addition to the existing manage right on the target parent (or on
  `*` for the root); otherwise `403 forbidden` and nothing moves. Until now a child granted at a
  lower level (`read`, `create-only`, `none`) travelled along with its parent into the target
  parent's inherited permissions. Renames and updates that keep the current `parentId` are
  unchanged. Same rule as the deletion of a trashed stream.
- `streams.update`: a `parentId` naming one of the stream's descendants is refused with
  `400 invalid-operation` (it was accepted and left the streams unreachable from the root).
- **Security: calls to a counterparty are refused when they would reach a private address.**
  Consent (CMC) deliveries, chat, revocations, scope updates, the capability read of an accept,
  delegation notices and OAuth revocation notices go to URLs the other side supplies. Such a call
  is now refused, before any connection, when the URL's host is or resolves to a loopback,
  private, link-local or otherwise reserved address (the address rules of webhooks, checked again
  at connect time), uses `http:` (unless `cluster.allowInsecurePeerUrl`) or carries credentials;
  it is also refused when the answer is a redirect or larger than 1 MiB. This platform's own host
  names (the host of `core.url`, `dns.domain` and its subdomains, the `service.api` host) are always
  allowed; an IP literal is not trusted that way, so a private `core.url` literal and other peers on
  a private network are listed in the new `cmc.allowedPrivateHosts` (host names, IPs or CIDR
  ranges, same grammar as `webhooks.allowedPrivateHosts`; checked at boot). As for webhooks, a peer
  name is refused when any of its addresses is reserved (a dual-stack name that also publishes a
  unique-local or link-local IPv6 address included). A refused delivery is
  permanent: the trigger event reports `cmc-handler-destination-refused` (or
  `cmc-capability-destination-refused` when an accept's offer read is refused) and it is not
  retried; an accept whose delivery is refused removes the data grant it had created, as for a
  rejected one.
- **Security (cross-account messaging, account delegation).** The plugin-managed regions of the
  `:_cmc:` and `:_delegation:` namespaces are now closed to user writes by every supported form of
  a stream id, including the store-prefixed form (`:local:<id>`, which addresses the same stream as
  `<id>`). A `streams.create` whose `parentId`, or a `streams.update` whose new `parentId`, is
  inside `:_cmc:` other than `:_cmc:apps` and the user-created streams under it (so `:_cmc:`,
  `:_cmc:inbox`, the `:_cmc:_internal` subtree, the plugin-owned `chats` / `collectors` segments),
  or inside `:_delegation:*`, is refused with `400 invalid-operation` (`cmc-reserved-stream` /
  `delegation-reserved-stream`); a plugin-managed stream cannot be moved out of its place, and
  cannot be trashed; and an `events.create` into the plugin-internal subtree is refused as before.
  This holds for every token, the owner's personal token included. Until now a store-prefixed id
  was judged as a different string and slipped past these checks, so a stream could be placed
  inside the plugin's internal area (whose events the plugin consumes) or a plugin stream moved
  under a parent an app grant reaches. A rename that keeps the current `parentId`, and all
  `:_cmc:apps:*` creation and moves within it, are unchanged.
- **Security (account fields).** The account-field guards (the primary email, which only
  `account.update` writes; the non-editable and hidden fields; the level caps on account-stream
  permissions) now judge the canonical spelling of a stream id, whatever store-prefixed spelling a
  request uses, on `events.create`, `events.update`, `events.delete`, `accesses.create` and
  `accesses.update`; an id that routes to the account store without naming a known account field
  is refused as an unknown stream, and a permission granted through an alias is stored under the
  canonical id. Until now an alias was judged as a different string, so a request could reach an
  account field around those guards; in particular an access holding `contribute` on the email
  field could change the account's primary email (the password-reset address) through the events
  API. On `accesses.create` and `accesses.update`, a permission naming an account field through a
  store-prefixed id is judged as that field from the first check on, the creator's own permission
  check included: an app holding only a `*` grant on the regular streams cannot hand out a
  permission on an account field through such an id (`403 forbidden`), while an app holding the
  field itself creates the child as before. Requests that use the canonical ids are unchanged.
- **Security (cross-account messaging).** The outbound retry worker now processes only records the
  server itself wrote (author, stream and type all checked); any other event present in the
  internal retry stream is retired without being processed. Until now a record crafted there could
  have the worker act on attacker-chosen content. Combined with the write refusal above, which
  stops such a record being created, and with the existing refusal of a retried accept the server
  authored.
- Cross-account messaging: `consent/invalidate-link-cmc` now withdraws a **single-use** invite
  nobody accepted yet (issue 160): the capability flips to `invalidated`, the `consent/request-cmc`
  trigger's `content.status` becomes `invalidated` (`invalidatedAt`, `reason`; from `pending`,
  `delivered` or `refused`), and the patient's later accept fails with `cmc-capability-invalidated`
  as for an open-link. The app that created the invite does this with its own token, on the
  invite's stream or an ancestor of it. On a consumed (accepted) single-use capability it stays a
  no-op success. The invite's offer text stays readable through the capability link until it
  expires (the link is kept so the later accept gets the typed error), so set a short `expiresAt`
  on sensitive invites. A withdrawal that races an accept wins: the accept is refused with
  `cmc-capability-invalidated` and no relationship is left. Until now every single-use invite was a
  no-op, so a link sent to the wrong person stayed usable until it expired. Clients that enumerate
  invite statuses: `invalidated` is no longer open-link only.

## 2.0.0-rc.55 - 2026-10-15

Docker image on Debian 13 (trixie) instead of Debian 12, bundled rqlite 10.6.0 (was 10.5.1; no
data-directory step within 10.x; native installs replace `bin-ext/rqlited` themselves). Log
masking hardened: contexts holding a BigInt, contexts that do not convert to JSON and non-string
messages are now masked; Error contexts reach the log file; no more `[winston] ... no transports`
line at start. A core without an SMTP host treats mail as not configured: one boot warning instead
of an error per registration, password-reset requests answer 200, `send-test` answers 503.
No migration.

- Docker image (operators): based on Debian 13 (trixie) instead of Debian 12 (bookworm), same
  Node 24.18.1; Debian 12 left its remaining critical and high OS-package advisories unfixed. The
  bundled rqlite is 10.6.0 (was 10.5.1; built with the patched Go toolchain): within 10.x no
  data-directory step is needed. Native installs: `storages/engines/rqlite/scripts/setup` now pins
  10.6.0 and checks the tarball's sha256; it never replaces an existing binary, so replace
  `bin-ext/rqlited` yourself while the core is stopped (INSTALL.md, "Upgrading the bundled rqlite").
  Images derived from ours (`FROM pryvio/open-pryv.io`) that `apt-get install` packages now resolve
  them against trixie.
- Operators: a process start no longer prints `[winston] Attempt to write logs with no transports,
  which can increase memory usage: ...` (once per process: master, API workers, HFS, previews) when
  no `logs.custom` is configured. The line was noise from the logger's own setup; nothing was lost.
- Operators (`logs.file`): an error logged with its Error object now carries the error's name,
  message (masked) and stack in the file's `context` field (it was `{}`), as the JSON console format
  does since 2.0.0-rc.54. The text console format already printed them.
- Operators (logs, security): a logged context holding a BigInt value had none of its credential
  keys (`token`, `password`, ...) masked, on every log target; with the JSON console format the log
  call threw instead. Such a context is now masked like any other, the BigInt written as a string.
- Operators (logs, security): a logged context that cannot be turned into JSON (a circular object,
  such as an HTTP request holding its client, or one whose `toJSON` or a getter throws) was printed
  as is, credential keys and `auth=` / URL credentials in clear, on the text console; the JSON
  console and the log file could fail on it. It is now masked like any other context: a cycle is
  shown as `[Circular]`, a branch that cannot be read as `[Unserialisable]`, nesting beyond 32
  levels as `[Too deep]`, and what lies beyond 20,000 values as `[Truncated]` (a log call stays
  cheap whatever it is given). Contexts that convert to JSON print exactly as before.
- Operators (logs, security): a log message that is not a string (such as a URL holding an access
  token as user info or in `auth=`) was written as is, after the masking; it is now masked like a
  text message. A function logged as context prints as `[Function: name]` instead of the function
  with its properties. Credential keys inside a text (`"token":"..."` in a logged JSON body) are
  now hidden whatever their case and for every key that is hidden as an object property (adding
  `secret`, `key`, `authorization`, `cookie`, `set-cookie` and others).
- Operators: a core with in-process mail (`services.email.method: in-process`, the default) and no
  SMTP host (`services.email.smtp.host` unset or a placeholder such as `REPLACE ME`, as on a fresh
  install) now treats mail as not configured: it logs one warning at boot (per process, like the
  other configuration warnings; a placeholder host is quoted in it) naming the mail classes that
  are switched on but not sent (welcome, password-reset, email-verification, MFA-change), and
  skips those mails quietly.
  Until now every registration and password reset logged an `unexpected-error (500)` and a
  "Sending email failed (in-process): ... services.email.smtp.host is required" line, although the
  registration itself succeeded. A configured SMTP host keeps the previous behaviour: a delivery
  failure is still logged as an error.
- `POST /:username/account/request-password-reset`: on such a core the request now answers 200
  (no mail is sent, as when `services.email.enabled.resetPassword` is false) instead of failing
  with `unexpected-error` (500).
- `POST /system/admin/mail/send-test`: with no SMTP host, or a placeholder one, the answer is now
  503 `api-unavailable` ("Mail is not configured: ...") instead of 500 `unexpected-error`.

## 2.0.0-rc.54 - 2026-10-15

Logging: a core with no log target configured (such as one installed with an earlier install
wizard) now writes its warnings and errors to stderr instead of dropping them; console logs carry
no ANSI colour codes in production; the master's messages appear once, through the logger, with a
new prefix (adjust any grep on `[master] WARNING:` / `[master] ERROR:`); the install wizard writes a
`logs:` section. No migration.

- Operators: when no log target is configured (`logs.console`, `logs.file`, `logs.fileSync` and
  `logs.custom` all inactive), the master and the workers now write their warnings and errors to
  stderr, so the journal or `docker logs` keeps them. Until now such a core logged nothing but the
  master's own lines: a configuration file without a `logs:` section, as written by the install
  wizard, turned every worker error into silence. Any configured target keeps the previous
  behaviour.
- Operators: console logs carry no more ANSI colour codes in the journal or `docker logs`, with the
  production defaults (`NODE_ENV=production`, the Docker image default), with a wizard-generated
  config and with the stderr fallback above. The production defaults asked for this with
  `logs.console.colorize: false`, a key the server never read; the setting is
  `logs.console.format.color: false` (default `true`, kept for interactive development). A config
  that still sets `colorize` can switch to `format.color`.
- Operators: the master process's messages now appear once, through the logger, instead of twice
  (a logger line plus a raw `[master] ...` console copy). Their text is unchanged, the prefix
  changes: `[master] WARNING: <msg>` is now `[warn]: [master:master] <msg>`, `[master] ERROR:
  <msg>` is `[error]: [master:master] <msg>`, `[master] <msg>` is `[info]: [master:master] <msg>`
  (with the console's timestamp). A grep on the message text (e.g. `Master process ready`) still
  matches; one on the `[master] WARNING:` / `[master] ERROR:` prefixes must change. The master's
  info lines follow `logs.console` like every other line (they are not printed when the console is
  off); a boot failure before the logger is ready still prints `[master] FATAL: ...` on stderr.
- Operators (`LOG_FORMAT=json` / `logs.console.format.json`): an error logged with its Error object
  now carries the error's name, message and stack in `context` (it was `{}`).
- Install wizard (`init`): the generated `pryv-config.yml` now has a `logs:` section, as in the
  production defaults: the console at `info` without colours, and errors in a daily file
  `<data folder>/logs/api-server.errors.log` (14 days kept) on the data volume. Configurations
  written by earlier versions can add the same section.

## 2.0.0-rc.53 - 2026-10-15

Group accounts in consent (CMC); revoke notices the counterparty could not take are re-sent until
they land, and the CMC retry loop now runs by default (`cmc.retryLoop.enabled: true`); every
consent and delegation teardown is now the `accesses.delete` deletion (deletion records); an offer
can no longer ask the streams the consent plugin manages on the accepter's account. Also: admin mail
template changes apply without a restart; operator tools log to stderr; the bundled event-types
catalogue is 1.3.0. Read the behaviour changes below before upgrading a CMC deployment, and size the
retry backlog of a core that ran with the loop off. No migration.

- Event types: the catalogue bundled with the server is now 1.3.0, with the consent (CMC) event
  types and fields of group accounts and of the revoke-notice pairing described below.
- Mail templates (admin, `services.email.method: in-process`): a template written or deleted
  through `PUT` / `DELETE /system/admin/mail/templates/:type/:lang/:part` is now used by every
  worker of the core from the next mail on. Until this release no worker used it before a restart:
  the worker that served the request never reloaded its templates, and in production mode the
  others kept rendering a version they had already compiled. When the serving worker cannot reload
  its templates, the request now answers 503 `api-unavailable` (the template is stored; repeat the
  request). Workers of the other cores still load it at their next start, and `bin/mail.js` writes
  still need a restart.
- Operators: the command-line tools `bin/mail.js`, `dns-records.js`, `breach-scope.js`,
  `integrity-check.js`, `observability.js` and `oauth-client.js` now write their logs to stderr, so
  their stdout holds only their output (a `bin/mail.js templates get … > file` backup used to start
  with a log line). Scripts that read these tools' logs from stdout read them from stderr now.

Group accounts in consent (CMC): a practice or a research team shares one Pryv account, its members
join it from their own accounts, and each member reads a patient's data under a short-lived access
that names them, created by the group's core on the patient's core through the patient's consent
grant; when a membership ends, those accesses are deleted and the deletion is recorded. Behaviour
changes for every CMC user: every consent and delegation teardown is now a soft delete with the
side effects of `accesses.delete` (deletion records visible with `includeDeletions`), an app
token may delete only the `shared` accesses it created, a revoke notice the counterparty could not
take is queued and re-sent over the next hours, and `cmc.retryLoop.enabled` now defaults to `true`
(the retry loop runs on every core; set it to `false` to keep it off). No migration.

### Consent (CMC): group accounts
- **Membership requests.** `consent/request-cmc` gains `request.membership: true`: the writer (the
  future member) asks to join the account that will accept the offer (the group). Such an offer may
  hold stream permissions only on the group's user-creatable `:_cmc:apps:<app>[:<path>]` streams
  (not the plugin's `chats` / `collectors` streams, not `:_cmc:inbox`, not `*`), at level `read` or
  `contribute`, with no feature permission and `accessType` absent or `'shared'`. A violation is
  refused at write with 400 `invalid-operation`, `error.data.id: 'cmc-membership-permissions-invalid'`
  (the list in `error.data.errors`); the group's accept applies the same rule again to the offer it
  reads and fails with the same id. On an admissible offer the server sets `request.allowUserChoice`
  to `true` (the administrator picks the teams) and `request.features.chat` to `false` (no chat
  channel; alerts from the group to the member stay). The hand-off is the capability URL (a link or
  a QR code), as for any invite.
- **The membership access.** The access minted by the group's accept is a `shared` access named
  `cmc-member:<appId>:<username>@<host>`, with the new role `clientData.cmc.role: 'member'` and
  `clientData.cmc.membership = { approvedBy, requestedScopes }`: `approvedBy` is
  `{ delegate: { username, hostSlug? }, relId }` when a delegate of the group account accepted,
  `null` when the owner did; `requestedScopes` lists the team streams the member asked for (the
  access's permissions are what was granted). The granted team streams are created on the group
  account. The accept that arrives in the member's `:_cmc:inbox` carries `membership: true`. A
  membership is not exempt from the personal-token gate: it cannot write `consent/accept-cmc` or
  `consent/scope-update-cmc` on the group account (`cmc-accept-requires-personal-token`). A chat,
  alert or ack written through a membership is refused with 403 `forbidden`,
  `error.data.id: 'cmc-member-channel-not-supported'`; a chat the group addresses to a member fails
  its trigger with the same id.
- **New event type `consent/member-access-cmc`: a member's access on a patient's account.** Written
  through a membership access on a team stream of the group:
  `{ counterparty: { username, host }, scopeStreamId?, permissions?, expireAfter? }`. The group's core
  creates a `shared` access on the patient's core through the consent grant the patient gave the
  group, which must be delegable (the group's invite asked `accessType: 'app'`). The access is
  bounded by the stream permissions the group's invite offered outside `:_cmc:` (default: those
  streams at `read`; the patient's core checks the grant again), lives `expireAfter` seconds
  (default `cmc.memberAccess.defaultTtl`, 24 h; within `minTtl` and `maxTtl`, 60 s and 7 d by
  default) and is named by the server (`cmc-member--<member slug>--<hash>`). `events.create` answers
  synchronously `{ event, memberAccess: { apiEndpoint, accessId, name, expires, attribution } }`.
  `apiEndpoint` carries the access's token and is returned in this answer only: never stored,
  logged or retried. `event` is the row as stored after the mint: `content.status` is `completed`
  (with `memberAccess` minus the endpoint, `member` and `relationshipAccessId`) or `failed` (no
  `memberAccess` in the answer). Asking again for the same patient with the same permissions returns
  the same access while it has more than five minutes left; other permissions replace it.
  `attribution` is `'stamped'`, or `'name-only'` against a patient core of an earlier release (see
  the member stamp below). `memberAccess`, `member`, `relationshipAccessId`, `status` and `failure`
  are server-owned: dropped from a client create, kept on update.
- **New event type `consent/member-revoke-cmc`: the offboarding record.** Written by the server on
  the membership's team stream when a membership ends, however it ends:
  `{ member, membershipAccessId, reason, records, status, outcome, residuals, failure }`, `reason`
  one of `revoke` (an administrator revoked it, or the member left), `accesses.delete`, `expired`,
  `narrowed` (an `accesses.update` removed teams, or a team stream was deleted: only the patients
  outside the teams the membership still covers when the sweep runs), `detach`, `vanished` (the membership
  access is gone but its records were still live: found by the periodic pass), `account-deleted`
  (no record is kept: the account is erased; its accesses on patient cores are deleted through the
  grants before the erasure). Each access minted for that member is deleted on its patient's core
  through the grant, then read back: `outcome[].result` is `deleted`, `absent` (already gone, or
  expired) or `residual` (the patient's core could not be reached or refused, or the relationship
  could not be read). A residual fails the record with `cmc-member-revoke-residual` and is retried
  (the retry queue, then the periodic pass, up to fifty residuals per pass); the access's own expiry
  bounds its life. A client write of this type is refused with 403 `forbidden`,
  `cmc-protected-event-write`. A patient relationship the group ends has its member accesses
  deleted through the grant before the revoke is delivered (no record is written for that pass).
- **The member stamp on the patient's account.** An `accesses.create` made with a delegable (`app`)
  consent grant may send exactly `clientData: { cmc: { role: 'member-child', member: { username,
  host } } }` (two strings of 1 to 200 characters without whitespace, control, bidirectional or
  zero-width characters, no other key). The server stores
  `{ role: 'member-child', member, group: { username, host }, viaAccessId, scopeStreamId, appCode }`,
  the group identity and the rest copied field by field from the authenticated grant (never an
  endpoint). Any other `clientData.cmc` sent by such a grant is refused with 400
  `invalid-operation`, `cmc-member-stamp-invalid`; from any other caller it is still
  `cmc-clientdata-cmc-forbidden` (which an earlier release answers to the stamp too: the group's core
  then creates the access once more without it, reported `name-only`, when
  `cmc.memberAccess.allowNameOnly` is true, and fails it otherwise).
- **Error ids.** Refused at write, 400 `invalid-operation` with the id in `error.data.id`:
  `cmc-member-access-not-member` (not written through a membership access; personal and delegate
  tokens included), `cmc-member-access-relationship-not-found` (no relationship with that patient
  under the scope, its handshake is not complete, or the invite it descends from was deleted:
  invite the patient again), `cmc-member-access-scope-outside-membership`,
  `cmc-member-access-permissions-not-subset`, `cmc-member-access-expiry-out-of-range`,
  `cmc-member-access-rate-limited` (ask again after the minute), `cmc-member-access-in-flight` (ask
  again shortly), `cmc-membership-permissions-invalid`, `cmc-member-stamp-invalid`. On the trigger,
  in `content.failure.reason`: `cmc-member-access-grant-not-delegable` (invite the patient again with
  `accessType: 'app'`), `cmc-member-access-peer-rejected`, `cmc-member-access-peer-unreachable` (ask
  again shortly), `cmc-member-access-membership-gone` (the membership ended during the mint; the
  access was deleted), `cmc-member-access-not-retryable`, `cmc-member-revoke-residual`; and
  `cmc-member-channel-not-supported` (above). A `forbidden` answer of the patient's core to the
  create is reported as `cmc-member-access-permissions-not-subset`. `content.failure.detail` never
  carries the patient core's answer body, only its error id and HTTP status.
- **Configuration (operators).** New `cmc.memberAccess.*`, read on the group's core: `defaultTtl`
  (86400 s), `minTtl` (60 s), `maxTtl` (604800 s; also the longest a residual can last),
  `ratePerMinute` (30 mint triggers per membership per minute, per worker process),
  `maxInFlightPerMembership` (1 mint at a time per membership and patient, per worker process),
  `allowNameOnly` (`true`: accept the name-only fallback against a patient core of an earlier
  release; meant to become `false` in a later release), `sweepIntervalMs` (60000, the periodic
  ledger pass). `cmc.retryLoop.*` (`intervalMs: 60000`, `perUserLimit: 100`) is now declared in
  `default-config.yml`, and **`cmc.retryLoop.enabled` now defaults to `true`** (behaviour change
  for every core: one read of each account's retry queue per interval on the designated worker):
  it carries the retry of a sweep that left residuals (6 attempts, about 30 minutes), the periodic
  ledger pass (memberships that expired or vanished, residuals re-swept, run once at boot then
  every `sweepIntervalMs`) and the re-sending of revoke notices (below). With it set to `false`
  nothing is queued at all (the queue no longer grows for a loop that never runs), a residual
  stays until the access expires, and a warning is logged at boot.
- **Revoke notices are re-sent until they land (issue 157).** A `consent/revoke-cmc` whose
  counterparty could not be reached (socket error, timeout, 5xx) after the in-request attempts is
  now queued, endpoint and body, in the account's hidden retry stream and re-sent by the retry
  loop after 1, 5 and 25 minutes, about 2 hours, then every 6 hours: 8 re-sends in all over about
  27 hours, then marked `failed-permanent` for the operator with the host but no token. The trigger
  reports `content.deliveryQueued: true` beside `peerNotified: false` and `deliveryFailure`. A raw
  `accesses.delete` of a relationship access and a delegation detach queue their notices the same
  way. A 4xx is the peer's answer and is not retried. Not queued: the notices of an account being
  deleted (no account is left to hold them; logged), and anything when `cmc.retryLoop.enabled` is
  `false`.
- **The retry loop retires its backlog instead of replaying it, and prunes what is settled.** A
  core that ran with `cmc.retryLoop.enabled: false` (the previous default) still holds, in each
  account's hidden retry stream, the retryable failures of that time (accepts, chats, scope
  updates the users saw fail), since they were queued even then. When the loop starts, a pending
  record older than its whole schedule (2 hours for a trigger, 30 hours for a revoke notice) is
  marked `failed-permanent` with `lastFailureReason: 'cmc-retry-stale'` and never dispatched;
  nothing months old reaches a counterparty. Settled records are pruned by the loop (a succeeded
  one on the next pass, a `failed-permanent` one after 30 days, deleted after the read so no page
  shifts under it), the stream is read in pages and only records that are due fill a pass (a
  record scheduled hours ahead never hides an older one that is due), every write of the loop on
  a record skips event versioning (a record holds a peer token: no history row keeps a copy), and
  each pass backs off from the accounts it found idle (no pending retry record, no open ledger
  record): such an account is read again after 10 minutes, an active one every minute, so a core
  with many dormant accounts reads each of them six times an hour instead of sixty; a record
  queued on an idle account waits about 10 minutes (plus at most one loop tick) for its first
  loop attempt; the records due in a pass are processed oldest first. In a
  cluster the master names the API worker that runs the loop (`PRYV_CMC_LOOP_WORKER`) and the
  replacement of a crashed one takes over, as for the webhooks service; until now the loop ran on
  cluster worker 1 only and stopped for good when that worker was restarted. New
  `cmc.retryLoop.startScheduler` (default `true`): `false` queues records but starts no scheduler
  in this process. Operators: size the backlog before upgrading a core that ran with the loop
  off; the retired records stay readable for 30 days.
- **A late revoke notice never takes a relationship re-established meanwhile.** The accept
  delivered to the requester now carries the accepter's `acceptEventId`, recorded on the
  requester's relationship access (`clientData.cmc.peerAcceptEventId`), and a revoke notice names
  the accept it ends and when it was issued (`content.acceptEventId`, `content.revokedAt`). A
  notice that lands hours later (the retry loop) after the parties re-established the relationship
  under the same scope tears nothing down when it names an earlier accept than the one the access
  pairs with: it stays in the inbox marked `content.superseded: 'relationship-re-established'`
  (apps: ignore such an arrival, keep the endpoints you hold); a sibling access created after
  `revokedAt` is kept. Peers of earlier releases stamp neither and are handled as before.
- **A group account's member records are the owner's.** An app or shared access, a membership
  access included, can no longer update or delete a `consent/member-access-cmc` or
  `consent/member-revoke-cmc` event (403 `forbidden`, `cmc-protected-event-write`), nor delete an
  event on `:_cmc:inbox` or under `:_cmc:_internal`; the owner's personal token can.
- **Deleting a team stream narrows the memberships covering it.** When a group deletes a stream
  under its `:_cmc:apps:*` for good (the second `streams.delete`, once trashed), every membership
  whose teams include it, lie under it or above it is swept as `narrowed` for the patients under
  that stream: the member accesses minted there are deleted on the patient cores, the record is
  written on the deleted stream's parent (or `:_cmc:apps`) and names the stream in
  `content.uncovered`. Trashing a stream is not a narrowing.
- **Versions.** The group's core and the member's core need this release (the member's core
  checks the membership request at write and marks the accept in the member's inbox; an earlier
  member core ignores `request.membership`, and the group's accept still applies the rule). A
  patient core of an earlier release gets name-only attribution (above). The deletion of the member
  accesses when a patient withdraws through `consent/revoke-cmc` needs 2.0.0-rc.52 or later on the
  patient's core.

### Consent (CMC), delegation and accesses: behaviour changes
- **A deletion record keeps no credential at rest.** Once a consent relationship access is
  marked deleted, every URL user part in its `clientData` is removed (host and path kept) from
  the deletion row and from the history rows its earlier updates snapshotted, and that
  deletion row loses its own token too, so a backup or an export of deletion records holds no
  credential of a consent relationship (other deletion records keep their token as before).
  Until this release the credentials were redacted in API answers only (2.0.0-rc.52).
- **Behaviour change (every CMC user): every consent and delegation teardown is now the
  `accesses.delete` deletion.** Accesses removed by the server outside the route (a
  `consent/revoke-cmc` written by either side, a revocation received from the counterparty, a
  delegation detach, the teardown at account deletion, a capability collected by an operator, a
  member offboarding sweep) were removed outright: no deletion record, their webhooks kept, their
  aliases held, the breach-scope index not tombstoned. They are now soft-deleted exactly as
  `accesses.delete` does: they appear in `accesses.get` with `includeDeletions: true` (name kept,
  token never), their webhooks are deleted and stopped, their aliases released, the breach-scope
  index tombstoned, the access dropped from every worker's cache, and the accesses they manage are
  deleted in the same pass. A re-accept after a revoke mints a fresh access: a deleted access is
  never reused and never blocks a name. Apps that list deletions will see these records.
- **An offer cannot ask a stream the plugin manages on the accepter's account.** A
  `consent/request-cmc` whose `request.permissions` names `:_cmc:inbox` (which holds every grant
  endpoint the accepter received), the `:_cmc:_internal` subtree, a chats / collectors leaf or the
  `:_cmc:apps` root is refused at write with 400 `invalid-operation`,
  `error.data.id: 'cmc-invalid-event-content'` (the stream named in `error.data.errors`), and the
  accepter's core refuses such an offer again at accept (`content.failure.reason:
  'cmc-offer-stream-not-offerable'`, not retried), whatever the requester's core checked. `*` and
  the accepter's own `:_cmc:apps:<app>[:<path>]` streams stay offerable. Before this release such an
  offer was accepted; the grant then carried both the offered `read` and the plugin's own
  `create-only` on the inbox, and only the order of the two entries kept the inbox unreadable.
- **`consent/invalidate-link-cmc` is scoped to the invite's stream.** The trigger must be written
  on the `:_cmc:apps:*` stream that holds the invite it names, or on an ancestor of it (the app
  root included). Written elsewhere, it fails with `content.failure.reason:
  'cmc-invalidate-link-scope-mismatch'` (not retried) and the link stays open, so a token with
  write access to one app scope cannot close the invites of another by naming their capability
  ids. The invite's stream is read from the server-written copy of the offer that the capability
  holds (which no client can edit or delete), so an invite event deleted by a member does not
  keep the link from being closed; a capability minted before that copy carried the stream falls
  back to the invite event, and is refused when neither can be read.
- **Behaviour change: an app token may delete only the `shared` accesses it created.**
  `accesses.delete` with an app token now refuses (403 `forbidden`) an access of another type
  whose `createdBy` names it, the rule `accesses.update` already applied. An app can only create
  `shared` accesses, so no regular caller is affected.
- **Behaviour change: `accesses.update` cannot remove the CMC plugin's record from an access.** An
  update that sends `clientData: null`, or a `clientData` carrying a `cmc` key (`null` included),
  for an access carrying `clientData.cmc` (consent grants, back-channels, capabilities, memberships,
  member accesses) is refused with 400 `invalid-operation`, `cmc-clientdata-cmc-forbidden`. Before,
  `{ clientData: null }` or `{ clientData: { cmc: null } }` removed the plugin's record (through a
  delegable grant, the member stamp of an access it created). Updating other `clientData` keys
  merges them beside the record, as before.
- **Behaviour change (delegation): a membership approved by a delegate administrator ends with the
  delegation.** It carries the delegation lineage, so detaching that delegate deletes it (unless the
  owner keeps it in `keepAccessIds`), tells the member and sweeps the member's accesses (reason
  `detach`). It is not a delegate token for the patient invites the member publishes: the delegation
  grant guard (`delegation-grant-requires-owner`) does not apply to `consent/request-cmc` written
  through it (it still applies to everything else). A delegate administrator cannot approve a
  membership requested from their own account (`cmc-membership-permissions-invalid`).
- **Directed invites were never routed.** `consent/request-cmc` `content.to` is recorded, not
  delivered, on the same platform as across platforms; the component's README and implementer's
  guide described a same-platform inbox delivery that does not exist. Hand the capability URL over.

## 2.0.0-rc.52 - 2026-10-14

Two security fixes in consent (CMC) and delegation: withdrawing a consent now also ends the
sub-accesses created from it, whichever path withdraws it, and a delegate no longer reads the
consent counterparties' tokens nor the credentials in the owner's webhook URLs. Operators: after
deploying, run `node bin/access-scope-audit.js` (read-only) to list sub-accesses left behind by
earlier withdrawals. Also: `logs.file.rotation.maxSize` caps the size of each daily log file;
admin pre-registration refuses badly shaped usernames. No migration.

- `POST /system/users/validate` (admin) refuses a username account creation would refuse (5 to 60
  lowercase letters, digits or dashes, starting and ending with a letter or digit) with 400
  `invalid-parameters-format`, before reserving anything. It used to reserve such a name (and its
  unique fields) and consume the invitation token, then account creation refused the name, leaving
  the reservation held.
- Logs (operators): `logs.file.rotation.maxSize` (e.g. `"10m"`, unit k / m / g) caps the size of each
  daily log file; a new file starts the same day when one grows past it. Unset by default (no
  change). With `logs.file.rotation.isActive: false` the log is one growing file at `logs.file.path`,
  to rotate outside (e.g. logrotate): the size keys that branch used to receive never applied.
  `production-config.yml`'s `logs.file.maxFileBytes` / `maxNbFiles` are removed; remove them from
  your own config too (they were passed under names winston ignores, so they never applied). Note:
  setting `maxSize` (like changing `days` or `level`) starts a new list of files to prune, so the
  daily files written before are no longer deleted after `days`: delete them once by hand.

### Consent (CMC) and accesses
- **Security fix: withdrawing a consent now also ends the sub-accesses created from it, whichever
  path withdraws it.** A consent grant minted as an `app` access (offer `request.accessType:
  'app'`) lets the requester create `shared` sub-accesses on the account. Until this release only
  a plain `accesses.delete` of the grant took them with it: a withdrawal written as
  `consent/revoke-cmc` (by either side), a revocation received from the counterparty, the end of
  a delegation and the deletion of the counterparty's account removed the grant alone, and the
  sub-accesses kept opening the data until their own expiry, which they need not have. Every one
  of these paths now removes the grant's live sub-accesses first, then the grant, and drops each
  from the access cache of every worker; a sub-access created through the grant while it was
  being removed is removed by a final pass (the same pass was added to `accesses.delete`). A
  revocation received from the counterparty whose local deletion fails is now reported as a
  failure of the arrival (and retried) instead of being recorded as applied. Operators:
  sub-accesses left behind by an earlier withdrawal are not removed automatically;
  `node bin/access-scope-audit.js` (read-only) now lists every live access whose creator is gone
  and not known to be personal, under "no longer managed", with its expiry, so they can be
  reviewed with the account owner and deleted with `accesses.delete`; accesses minted by the
  platform itself (consent grants, OAuth, SSO and MFA sessions, delegation markers) are not
  counted as "creator not found" any more.
- An access created under a caller id (`Authorization: <token> <callerId>`, recorded as
  `createdBy: '<id> <callerId>'`) was invisible to the access that created it: `accesses.delete`
  of that creator did not cascade to it, the creator could not delete it itself (403), the
  creator's `accesses.get` (live and `includeDeletions`) did not list it, and the chain
  revocation that answers a reused OAuth refresh token did not reach it. All of these now match
  on the creating access's id, as `accesses.update` already did (`bin/hfs-author-scrub.js`
  counts such accesses the same way). What a caller may see or delete is unchanged: its own
  creations only.

### Accesses, webhooks and delegation
- **Security fix: a delegate no longer reads the consent counterparties' tokens, nor the
  credentials in the owner's webhook URLs.** A delegated personal access is handed no credential
  of the owner's accesses (`accesses.get`, `getOne`, `update`, `checkApp` return them without
  `token` and `apiEndpoint`), but a consent (CMC) relationship access also keeps the
  counterparty's endpoints in `clientData.cmc` (`counterparty.apiEndpoint`,
  `backChannelApiEndpoint`), with their tokens, and those were returned as stored; likewise
  `webhooks.get`, `getOne`, `update` and `test` returned every webhook's `url` as stored,
  receiver secret included. Now, wherever an access is returned without its credentials, every
  URL inside its `clientData` comes without its user part: as a whole string, inside a longer
  text, percent-encoded in a query, or in a spelling the URL parser accepts (`https:\\token@host`).
  Host and path are kept, so the record still says which endpoint it means. And a webhook
  returned to such a caller (one that neither owns the webhook's access nor created it) carries
  its `url` reduced to scheme, host and path: the user part, the query and the fragment are
  removed, since a receiver secret is usually one of them; a secret placed in the path is not
  recognised. Limits: only URL user parts are redacted in `clientData`; any other value an app
  stores there (a bare token, for example) is returned as stored; a delegate writing back a
  `clientData` it read persists the redacted URLs. The owner's own reads are unchanged, and so is
  what is stored for a live access. A deletion record (`accesses.get` with `includeDeletions`),
  which never carried the access's own token, is redacted the same way for every caller in the
  response. The stored row keeps the credentials until 2.0.0-rc.53, which removes them.

## 2.0.0-rc.51 - 2026-10-13

Backup and restore: an incremental backup no longer overwrites the full backup it continues.
Operators who ran `bin/backup.js --incremental` with an earlier release must check those
directories (see the operator step below) and take a new full backup. Also: a config declaring
`custom.systemStreams.other` streams is refused at boot; MFA login and enrolment cleanups; SQLite
audit and event reads use the indexes; Docker Hub `latest` follows the release tags. Contains
2.0.0-rc.50 .. rc.46 (read their notes if you have not deployed them).

### Backup and restore
- **Operator step: check every directory that ever received `--incremental` before this release.**
  It is damaged, and nothing in it can be repaired: it holds only the last delta. Signs: no
  `chain.json`, and its `manifest.json` says `"backupType": "incremental"` (`node bin/backup.js
  --inspect <dir>` prints `DAMAGED`; for an encrypted directory pass the same secret as for a
  restore). `--restore` of such a directory is now refused with that message
  (`--allow-incomplete` restores the delta anyway). Take a new full backup into a new directory
  and continue with `--incremental` from there. Full backups written by earlier releases are not
  affected and restore unchanged.
- **Incremental backups are now written next to the full backup, never over it.** Until this
  release, `bin/backup.js --output <dir> --incremental` wrote the changes since the previous run
  into the SAME files as the full backup in `<dir>`, replacing them, and `--restore` of such a
  directory reported success while restoring only the last delta. With encryption, every run also
  minted a new key, so files the delta did not rewrite (attachments of unchanged events) were left
  under a key no longer described by `encryption.json`. An incremental run now writes its own
  `incrementals/<runId>/` directory with its own manifest and its own `encryption.json`, and
  `chain.json` at the root lists the runs; `--restore` applies the full backup and then every
  incremental in order (a newer version of a stream, access, event or attachment replaces the
  older one; deletions included); `--through-run <runId>` restores up to a given run;
  `--inspect <dir>` lists a backup directory and says whether it is sound.
- An incremental run no longer misses the items changed between the start and the end of the
  previous run (its window now starts at the previous run's snapshot time, with a one-minute
  overlap that restore merges away), and it now carries the deletion of streams, accesses and
  webhooks (their deletion time counts as a change).
- Continuing an encrypted chain needs the same key model: the passphrase is checked against the
  previous run before anything is written; for a recipient public key, the same key (the private
  key is no longer needed on the backup host, which was the point of that model; it is needed
  once, to continue a backup written before this release: the chain start reads its manifest).
- Two incremental runs into the same directory at the same time (an overlapping schedule): the
  second to finish is refused, its directory is left aside (reported as not listed, never
  restored), and the chain keeps the first; the next run covers the changes. Before, the second
  silently replaced the first in `chain.json`. A restore also refuses a `chain.json` whose runs
  were reordered.
- The decrypt script run from a run directory copied out of its chain (decrypted alone) no longer
  writes its plaintext mirror inside the backup's `incrementals/` by default: it goes next to the
  backup directory (`<backup dir>-<runId>-decrypted`).
- Each incremental run of an encrypted backup also carries the current `decrypt-backup.mjs` and
  `RESTORE-README.md`. On a chain, use the newest run's script (it finds the chain root when run
  from a run directory): the root copy of a backup started before this release does not know
  incremental runs and is kept as written.
- A restore no longer re-creates an account deleted between two runs of a chain: a run made
  without `--user` records that it covers the whole core, and an account such a run does not list
  is dropped from the restore (logged by name; `--through-run <the run that last held it>`
  restores it as of then). `--inspect` shows each run's scope and the accounts deleted along the
  chain.
- Series emptied after a run no longer come back on restore: every run records the series of each
  user it exports, an empty series included (before, a user without measurements had no series
  file in the run, and the restore took the previous run's).
- `node bin/backup.js --help` (and `-h`) prints the usage of the backup tool; it printed an
  empty generic option list.
- SQLite: a core running while `bin/backup.js --restore` (or any other process) deletes or
  replaces an account's `account-1.0.0.sqlite` now reads the new file. Until this release it kept
  reading the deleted one through its open connection, for as long as that connection stayed open
  (the account looked unknown, or kept its old password and account fields), and an account-field
  or password change made in that window was written into the deleted file and lost. Other
  per-user SQLite files already followed their file on disk.

### Login and MFA
- A login refused after its MFA session was opened (a storage error while the session or the
  personal access is written) now ends that MFA session; it no longer holds one of the account's
  pending-session places until it expires.
- Two concurrent `mfa.activate` calls that both fail (provider error) no longer discard the
  enrolment that was pending before them; a single failed activation already left it in place.

### Configuration
- **A config declaring `custom.systemStreams.other` with any entry is refused at boot** (and by
  `bin/check-config.js`) with a message. Such streams were listed among the system streams but
  had no storage: `streams.get` did not return them and no event could be written in them. Remove
  the section (an empty list is accepted); account fields belong under
  `custom.systemStreams.account`. The shipped `development-config.yml` no longer declares one.

### Audit and event reads
- `events.get` on the audit streams no longer stalls the API worker on a large audit log
  (issue #156). With the SQLite audit engine, a read such as an account export
  (`streams=[":_audit:accesses",":_audit:actions"]` with an open time range) scanned and sorted the
  user's whole audit file before applying `limit`, synchronously: with a file of a few GB the worker
  stopped answering every other request for minutes. Such a read now walks the time index and stops
  at `limit`. Results are unchanged. The same fix speeds up `events.get` with `streams` `*` (or no
  stream filter) on the SQLite event store.

### Docker images
- **`latest`:** `pryvio/open-pryv.io:latest` and `pryvio/open-pryv.io-encrypted:latest` now
  follow every release tag, release candidates included. Until this release `pryvio/open-pryv.io:latest`
  still pointed at the v1 image (1.7.1, 2021), so a plain `docker pull pryvio/open-pryv.io` installed
  v1, and the encrypted image had no `latest` tag. Production deployments should keep pinning an
  explicit version tag.

## 2.0.0-rc.50 - 2026-10-13

Hardening of API inputs and query semantics, sessions, sockets, registration, access requests,
notifications and account deletion. Contains 2.0.0-rc.49 (read its notes if you have not deployed
it); the Docker image no longer ships `npm` / `npx`. Client-visible: a stream query whose `all` entry names no
stream now matches nothing; time bounds must be finite; `accesses.get` validates its options and
`includeDeletions=false` leaves deletions out; deletion records (`includeDeletions`,
`includeDeletionsSince`) are returned only to an access reading the whole store; the account root
stream can no longer be granted at a writing level; account fields written through events follow
the field's rules and take the server time; query-string keys can no longer shadow built-in object
properties; the first decision posted on an access request wins; OAuth2 PKCE values must have the
RFC 7636 form; new usernames of the `xn--` / `??--` forms or of the shape of a minted alias are
refused, and a delegated account takes a username only under the registration rules; the owner of
an account that is the delegate of an account without email cannot delete it with the personal
token. Notifications: scoped Socket.IO subscriptions and webhooks follow the stream tree and their
access; `accessUpdated` goes only to the sockets of the updated access; each webhook is called once
per change (it was called once per API worker); `webhooks.test` follows the webhook's minimum
interval (`429` otherwise); the webhooks of a renamed account follow it, those of a deleted account
stop. A preview of an image declaring too many pixels answers `413`. Operators: run the read-only
counts listed in the deploy notes before deploying (local events carrying an account stream id
next to another stream, accesses granting the account root above `read`, usernames of the shapes
now refused); a core configured with `integrity.algorithm: md5` or `sha1` refuses to boot; the
admin key fingerprint of the boot log changes (name and value); new log files are created `0640`
in `0750` directories; `bin/check-config.js` reads keys set as environment variables;
`--bootstrap` writes its own `bootstrap-config.yml` and no longer replaces `override-config.yml`;
MFA SMS sends gain a per-core hourly cap and a platform-wide per-destination budget.

### Events

- Stream queries: an `all` entry that resolves to no stream (unknown, or also excluded by `not`)
  now makes its query match nothing. The entry was ignored, so `{ "any": ["A"], "all": ["X"] }`
  returned every event of `A` when `X` did not exist. The same holds for webhook and socket.io
  notification scopes: a scope whose streams resolve to nothing matches no event (it matched
  every event). A scope set while its access could read no stream (a `*` scope on an account
  that has no stream yet) matches no event until it is resolved again: after a stream change
  (see Notifications) and, for a webhook, also after an `accesses.update` of its access or a
  `webhooks.update` setting its `scopes`.
- Stream queries: a store root (`:local:`, `:<store>:`) stands for `*` and follows its rules: it
  can only appear alone in `any` (it was accepted mixed with other ids and in `all` / `not`). A
  stream id with a malformed store prefix (`:abc`, `::x`) is refused with
  `invalid-request-structure` (it answered `unknown-referenced-resource` or a store error).
- `events.get`: `fromTime`, `toTime` and `modifiedSince` must be finite numbers; `1e999` or
  `Infinity` is refused with `invalid-parameters-format` (PostgreSQL cores answered no event,
  SQLite cores `500`).
- `events.get` on SQLite cores, now as on PostgreSQL cores: `skip` without `limit` pages the
  result (it answered `500`), and `includeDeletions` with `modifiedSince` returns the deletions
  paged by `limit` / `skip` and ordered by `sortAscending` (every deletion was returned, newest
  first); a deletion made exactly at `modifiedSince` is no longer returned (the bound is strict,
  as for events; it was inclusive).
- Account fields written through `events.create` / `events.update` (`:_system:language`, editable
  custom fields): the value follows the field's own rules whatever event type is sent. `language`
  takes 1 to 5 characters, as in `account.update`; a field configured with a pattern
  (`regexValidation`) must match it, as at registration; a string holds at most 300 characters and
  a number must be finite. Refused with `invalid-parameters-format`; any string was stored. The
  rules apply when the call sets the value: a value stored before keeps the event updatable. The
  field takes the server time when the call sets its value: a `time` sent by the client is ignored
  (it dated the field and its `modified`).
- An event naming an account stream next to another stream (`["diary", ":_system:language"]`) is
  refused at creation with `invalid-operation`, and so is an update setting such stream ids; the
  event was stored as an ordinary event while the platform index recorded its content as the
  field's value. Events stored that way before stay readable and updatable when the update leaves
  their stream ids alone.
- Account fields that are unique on the platform (custom `isUnique` account fields): writing a new
  value with `events.create` now releases the previous value (it stayed reserved for the account,
  so nobody else could take it, and the reservations piled up); with `events.create` and
  `events.update`, the previous value is released only once the event is written, and a write that
  fails releases the value it had claimed. Values left reserved by earlier versions stay reserved.
- `events.get?includeDeletions` and `streams.get?includeDeletionsSince`: deletion records were
  returned to any token, whatever its permissions. They keep no streams (unless
  `versioning.deletionMode` is `keep-everything`), so they are now returned only to an access that
  reads the whole store: personal, or `*` read with no `none` / `create-only` exception (the
  entries the server adds itself do not count). Another access gets an empty `eventDeletions` /
  `streamDeletions` list; with `keep-everything`, it gets the event deletions whose kept streams it
  can read. Effect on sync clients: a lib-js `Monitor` on a stream-scoped app token no longer
  receives final deletions (trashing still arrives as an update); personal and `*` read tokens see
  no change.

### Streams

- `streams.create`: an id naming a built-in object property (`constructor`, `__proto__`,
  `toString`, `hasOwnProperty`, `prototype`, ...) is refused with `invalid-item-id`. A stream
  created earlier with such an id now gets the permissions a `*` or parent grant gives (it was
  refused to every non-personal access reaching it that way).

### Accesses

- `accesses.get`: `includeDeletions` and `includeExpired` must be booleans (any value was
  accepted), and `includeDeletions=false` leaves the deletions out (they were returned for any
  value given).
- `accesses.create` / `accesses.update`: the account root stream `:_system:account` can be granted
  at `read` or `none` only; `create-only`, `contribute` and `manage` are refused with
  `invalid-operation`. A grant on the root applies to every account field below it, hidden ones
  included; grant the fields themselves to write them.

### Notifications

- Scoped Socket.IO subscriptions and scoped webhooks now cover the streams created (or moved)
  after they were set: a scope on a stream matches events in a child created later. The scopes are
  resolved again after each stream change (create, update, trash, delete). An event written in a
  new child within milliseconds of its creation can still be missed by a socket while it re-resolves.

### HTTP

- Urlencoded requests: `_method` must be one of `GET`, `POST`, `PUT`, `DELETE` and `_json` must
  hold a JSON object or array; a repeated `_auth` or `_method` field is refused. Each is refused
  with `invalid-request-structure`; any method name was taken, and a `_json` holding `null`, a
  number or a string reached the method (often a `500`).
- An `auth` query parameter that is not a single string (`?auth[x]=y`) carries no token: the call
  is answered `401 invalid-access-token` (it answered `500`). A repeated `?auth=` keeps the first
  value, as before.
- Profiles (`profile.update`), event `clientData` updates and webhook scope names keep a
  `__proto__` key as an ordinary entry; it was silently dropped.
- Attachment download: an attachment whose stored file name cannot be encoded (e.g. it holds a
  lone UTF-16 surrogate, possible only through a restore) is served with
  `Content-Disposition: attachment` without a file name; the download answered `500`.
- Query strings are parsed without letting a key shadow a built-in object property: parameters
  such as `?hasOwnProperty=...`, `?toString=...` or `a[constructor]=...` are now ignored (API,
  HF and previews servers). The bracket syntax (`streams[]=a&streams[]=b`) and repeated keys
  work as before.

### Hosted sites

- A proxy site refuses, with `400`, a request path holding an encoded `/` or `\` (`%2F`, `%5C`),
  a segment that is `.` or `..` once decoded, or a malformed percent-encoding; such paths were
  forwarded, and an upstream that decodes before normalising could serve content outside the
  configured base path.

### Sessions and socket.io

- A personal session is extended only by a call that passed every check, the custom auth step
  included; a call the custom auth step refused extended it.
- socket.io namespaces: `/<username>/<username>` (the DNS-less form) must name the same account
  twice; `/<other>/<username>` is refused before any namespace exists (it connected to
  `<username>`).
- A socket connected through an alias of an account (`/<alias>`) receives the account's
  notifications (`eventsChanged`, `streamsChanged`, `accessesChanged`, `accessUpdated`); it
  received none, and an access change re-checked its connection only at the periodic sweep.
- `accessUpdated` (access id and new serial, after `accesses.update`) is now sent only to the
  sockets authenticated with the updated access; it was sent to every socket of the account. The
  other sockets still get `accessesChanged`. lib-js uses `accessUpdated` to refresh the
  connection's own access info, which is unchanged.

### Access requests (`/reg/access`)

- `POST /reg/access/:key` on a request that already holds a decision: the first decision wins
  and is never rewritten. The same decision again (`ACCEPTED` after `ACCEPTED`, `REFUSED` after
  `REFUSED`) is answered with the stored outcome, exactly as the first post was (`200` with the
  stored body for `ACCEPTED`, `403` for `REFUSED` / `ERROR`), whatever the new body holds; a
  different decision is refused with `409 invalid-operation` (`data.status` names the stored
  one). Any later post replaced the outcome, even after the app had read it.
- The polling key is 32 characters (192 random bits); it was 16 (96 bits). Same alphabet
  (letters, digits, `-`, `_`).
- `POST /access/invitationtoken/check`: at most 10 checks a minute from one address (an IPv6
  address counts toward its /64), per core; past it `429 too-many-attempts` with `Retry-After`.
  The check was unlimited.

### OAuth2

- `/oauth2/authorize`: the S256 `code_challenge` must be 43 base64url characters (the encoded
  SHA-256 of the verifier); another value is answered with an `invalid_request` redirect. Any
  non-empty string was accepted.
- `/oauth2/token` (`authorization_code`): `code_verifier` must be 43 to 128 characters of
  `[A-Za-z0-9-._~]` (RFC 7636); another value is answered `400 invalid_request` and leaves the
  code redeemable. Any non-empty string was accepted.

### Registration and accounts

- New usernames whose 3rd and 4th characters are `--` (`xn--...`, the IDNA form of a Unicode
  name, and the other `??--` forms reserved for DNS labels), and names of the shape of a minted
  alias (`r-` followed by 8 letters or digits), are reserved: refused at registration
  (`409 item-already-exists`), reported `reserved: true` by `check_username`, refused by
  `account.update` username change (`invalid-operation`), by `/system/users/validate` and by
  `delegations.createAccount`. Existing accounts are not affected.
- `delegations.createAccount` (`POST /:username/delegations/controlled`): the username follows
  the registration rules: a name outside the registration pattern (uppercase, `.`, `_`, under 5
  or over 60 characters, leading or trailing `-`) is refused with `400
  delegation-invalid-username` (new error id), a reserved name with `409
  delegation-username-taken`. Any non-empty string was accepted. Checked on the delegate's core
  and again on the core that creates the account.
- `account.update` `emails.resend`: an address another account has proved since it was added is
  refused with `item-already-exists`, and no mail is sent; the mail went out with a link bound to
  fail.
- MFA SMS: the per-user hourly send budget follows the account (user id): a username change no
  longer gives a fresh budget, and the next holder of a released username no longer inherits a
  spent one.
- `account.changeUsername`: the account's webhooks keep firing under the new username; they
  stopped silently (they listened under the former name until the next restart of the core).
- An account created without an email (e.g. by its delegate) that is then given one with
  `account.update` (or `emails.setPrimary`) now stores it as its primary email. The address was
  reserved on the platform but never stored, so the account showed no email, a password reset had
  no recipient, and deleting the account kept the address reserved. Accounts already in that state:
  set the email again. The platform integrity check now reports such an account as "email rows but
  no primary email" instead of an unknown account.

### Account deletion and delegation

- Account deletion: the account's webhooks stop at once; they stayed loaded under the username
  until the next restart of the core.
- Account deletion: the high-frequency series of the account are dropped again as the last step,
  so points written during the deletion (through a series credential still cached) no longer
  survive it.
- `DELETE /users/:username` with the account's personal token is refused (`invalid-operation`,
  `data.controlledAccountsWithoutEmail`) while the account is the delegate of an account with no
  email: an account created by its delegate has no usable password until its owner sets one, so
  deleting the delegate would leave it with no way in. Setting an email on it (proved or not)
  lifts the refusal. A deletion with the admin key goes through and is logged.
- New `POST /{controlled}/delegations/controlled-side/status` (control access only): answers
  `{ hasEmail }`, so the delegate's core can apply the rule above when the controlled account is
  on another core. A core that cannot answer (older version, unreachable) does not hold the
  deletion.

### Webhooks

- A webhook was called once per API worker for each change (twice with the default
  `cluster.apiWorkers: 2`): every worker ran the webhooks service with every webhook. One API
  worker now runs it; its replacement takes over when it restarts.
- Scoped webhooks follow their access: when `accesses.update` narrows the access, the scopes are
  resolved again; a scope naming a stream the access no longer reaches is removed, and a webhook
  left without any scope becomes `inactive` (it is never turned into an unscoped webhook). A `*`
  scope of an access narrowed to no readable stream stays, and matches no event until the access
  can read a stream again.
- `webhooks.update` with `scopes`: the new map replaces the stored one (removed keys stayed stored)
  and applies at once (the running webhook kept the previous scopes until a restart). Scopes set by
  the account owner's personal token are resolved against the webhook's own access, never the
  wider personal one.
- Deleting an access stops its webhooks at once (they were deleted from storage but kept running
  until the next change or a restart).
- `webhooks.test`: one test call per webhook per `minIntervalMs` (the interval of the webhook's
  deliveries, 5 s by default), across every worker and core; a call within the interval is
  refused with `429 too-many-attempts` and `Retry-After`, and the receiver is not called. Test
  calls were unlimited.

### Previews

- A preview of an attached image declaring more pixels than `eventFiles.previewsMaxInputPixels`
  (default 100 000 000) is refused with `413 payload-too-large` before the image is decoded; a
  small file can declare a huge canvas. Up to about 268 million pixels were decoded (larger ones
  answered `500`).

### Operators

- `GET /reg/admin/invitations/post`: `count` must be an integer from 1 to 1000 (absent: 1);
  another value is refused with `400 invalid-parameters-format`. Any count was generated (and
  `0` or a non-number gave 1).
- `GET /reg/admin/servers/:src/rename/:dst`: `dst` must be a core registered on the platform,
  else `400 invalid-parameters-format` and nothing is moved. Any well-formed id was accepted.
- `POST /system/users/validate` with a `core`: the name is claimed for that core and a mapping
  held by another core is never overwritten (`400 item-already-exists`, the rows reserved by the
  call given back). It was overwritten.
- `PUT /system/users`: a unique value (e.g. `email`) another account holds is refused with
  `409 item-already-exists` and nothing is written; the value was taken over.
- Boot warning when `oauth.clientRevokeCheckSeconds` (open-socket re-validation) or
  `caching.accessMaxAgeSeconds` (access cache lifetime) is above 300 s: a revoked or narrowed
  access may keep working that long.
- `bin/backup.js` restore: the whole restore is refused, before anything is written, when a
  username of the manifest, the owner of a platform row or a register server mapping is not one
  safe segment or is a name the platform routes itself (`pryv...`, `reg`, `access`, `mfa`, `lsc`,
  the core's own route names, hosted site names); platform rows were written unchecked. A
  username that is only a word of the registration list (refused to new accounts) is restored,
  with a warning in the log. Platform rows are read and checked before
  any user is restored. A single-user restore of a username that now belongs to another account
  is refused, with or without `--overwrite` (with it, the backed-up account was mixed into the
  current holder of the name).
- `integrity.algorithm` accepts `sha256` and `sha512` only: `md5` and `sha1` (and any other
  value) refuse the boot, and `bin/check-config.js` reports them; any listed algorithm was
  accepted, and an unknown one was refused only while integrity was active. The integrity values
  are unkeyed checksums: they detect corruption, not a change made by someone who can write the
  storage (the docs now say "checksum"). Switching a core away from `md5` / `sha1` makes the
  events and accesses written before no longer match their checksum (`bin/integrity-check.js`
  reports them).
- Boot log `[platform-config-snapshot]` and `bin/observability.js show`: the admin key appears as
  `auth.adminAccessKey.fingerprint`, an HMAC-SHA256 of the admin key keyed by
  `auth.filesReadTokenSecret` (16 hex characters; both secrets are the same on every core, so the
  values still compare across cores); it was `auth.adminAccessKey.sha256`, a prefix of the plain
  SHA-256 of the key, which a log reader could check candidate keys against. Testing candidates
  against the new value also needs `filesReadTokenSecret`, which is never logged. The logged value
  and the snapshot `hash` change once, with the upgrade: compare cores running the same version.
- Logs: an `Error` passed to the logger is masked like other values (message, stack, fields,
  cause; it was printed as is); more credential names are hidden (`key`, `readToken`,
  `passphrase`, `adminAccessKey`, `filesReadTokenSecret`, `atRestKey`, `piiHmacKey`,
  `access_token`, `refresh_token`, `id_token`, `client_secret`, `code_verifier`, `cookie`); the
  user info of a URL (`https://<token>@host/`) is replaced by `(hidden)`; the `DEBUG=pryv:*`
  output is masked too (it printed raw values, e.g. the token of an updated access in the cache
  synchronisation messages).
- Log files (`logs.file`, `logs.fileSync`, the rqlited output file) are created with mode `0640`,
  and their directory, when the core creates it, `0750`; they were created `0644` / `0755` (with
  the usual umask). Existing files and directories keep their modes. A log shipper reading them
  as another user needs the files' group.
- Previews: at most `eventFiles.previewsRenderConcurrency` (default 2) previews are rendered at
  once by the previews worker, the others wait; renders were unbounded. See also
  `eventFiles.previewsMaxInputPixels` above.
- Docker image: `UV_THREADPOOL_SIZE=16` (Node's default is 4). Password hashing, file system
  calls (attachments, SQLite files), DNS lookups (webhook targets) and compression share that
  pool: a burst of logins no longer stalls the rest. Override with `-e UV_THREADPOOL_SIZE=<n>`.
- Docker image: `npm` and `npx` are removed once the dependencies are installed. The server never
  runs them, and the copy bundled with the Node base image carried its own vulnerable
  dependencies. A script that ran `npm` inside the container must run it elsewhere.
- `bin/master.js`: a worker that keeps dying soon after it started is replaced after a delay
  doubling from 1 s up to 30 s (the first replacement is immediate, a worker that stayed up a
  minute resets the delay); the master logs the delay. Crashed workers were replaced at once,
  without limit.
- `bin/backup.js`: a backup without `--recipient-pubkey` or a passphrase prints a warning on
  stderr that it is written in plaintext (it holds every account's data, access tokens included).
  New `--passphrase-file <path>`: the passphrase on the first line of the file (encryption for a
  backup, decryption for a restore), so it shows neither in the process list nor in the shell
  history; it excludes `--encrypt-passphrase` / `--decrypt-passphrase`.
- `bin/check-config.js` now reads configuration keys set as environment variables
  (`platform__piiHmacKey`, `storages__base__engine`, ...) the way boot does: under the checked
  file, above the base layer. A core configured through its environment (Docker) no longer gets
  false "missing or unset" problems. The output names the variables it merged, never their values.
  ([#155](https://github.com/pryv/open-pryv.io/issues/155))
- Joining a cluster (`bin/master.js --bootstrap`) no longer replaces `override-config.yml`: the
  cluster identity, platform secrets and rqlite mTLS settings go to a new `bootstrap-config.yml`
  (0600) in the same directory, loaded just below `override-config.yml` (which stays the
  operator's and wins) and above environment variables and `--config`. The join is refused while
  `override-config.yml` sets a key the bundle provides (it lists them; `--bootstrap-force` keeps
  them). On a core that joined with an earlier version, a re-join moves the `override-config.yml`
  that version wrote to `override-config.yml.bootstrap-<date>.bak` (copy back any setting you had
  added). Already-joined cores need nothing. Docker: the entrypoint prepares
  `/app/config/bootstrap-config.yml`; a read-only `/app/config` mount needs that file writable for a
  join. `bin/check-config.js` reads `bootstrap-config.yml` next to the checked file, as boot does.
- MFA SMS send limits: a new `services.mfa.methods.sms.sendLimits.perCorePerHour` (default 100, 0
  disables) caps the SMS a core sends per hour, all users together, against toll fraud through many
  accounts and premium-rate numbers; reaching it is logged (WARN). `perDestinationPerDay` is now
  counted platform-wide (it was per core, so N cores allowed N times the budget); when the platform
  store cannot be reached the send is refused. Expired counters are swept with the periodic
  access-state sweep.

## 2.0.0-rc.49 - 2026-10-12

Hardening release. Client-visible: JSON answers carry `Cache-Control: no-store` and
`Vary: Origin`; a path id always wins over an `id` query parameter; HF series points and query
bounds are checked strictly; `accesses.checkApp` compares feature permissions; access deletion
records no longer carry the token. Fresh installs get working default UI assets. Contains
2.0.0-rc.48 (read its notes, including the `bin/events-stamp-backfill.js` step, if you have not
deployed it). Operator steps: backups, the
`bin/breach-scope.js --output` reports and the `config-to-env` env file are now written owner-only
(`0600`), so adjust any process that reads them as another user; a restore refuses backups whose
user ids or names are not one safe file name, or that keep data behind symbolic links (see
Operators below).

### Accesses

- `accesses.get?includeDeletions=true`: the deletion records in `accessDeletions` no longer carry
  the `token` (nor an `apiEndpoint`) of the deleted access, whoever the caller. A deleted access's
  token opens nothing; the records keep their id, name, type, permissions and `deleted` time.
- `accesses.checkApp`: a feature permission of the existing app access (e.g.
  `{ "feature": "selfRevoke", "setting": "forbidden" }`) now matches only a requested entry with
  the same `feature` and `setting`. Any feature entry matched any other before, so a request
  changing a feature setting was answered with `matchingAccess` instead of `mismatchingAccess`
  (no new consent asked). A request carrying a feature permission and matching no existing access
  is now answered with `checkedPermissions` (the feature entry as sent); it was refused with
  `invalid-parameters-format` (missing `defaultName`).

### HTTP

- **Cache directives (client-visible).** Every API answer in JSON now carries
  `Cache-Control: no-store`, unless the route sets its own (the OAuth2 discovery document keeps
  its `public, max-age`), including the answers to a malformed request body and the `502` /
  `504` answered when a series or previews worker is unreachable or silent; a browser or a
  shared cache no longer keeps API answers. Every answer
  also carries `Vary: Origin`, since the CORS headers echo the request's `Origin`; preflight
  (`OPTIONS`) answers add `Access-Control-Request-Method` and `Access-Control-Request-Headers`.
  Answers that are not JSON (attachments, previews, the HTML root page) are unchanged.
- The routes that take an id in the path (`GET` / `DELETE /accesses/{id}`, `GET` /
  `DELETE /events/{id}`, `DELETE /streams/{id}`, `GET` / `DELETE /webhooks/{id}`,
  `POST /webhooks/{id}/test`) now always act on that id: an `id` query parameter used to replace
  it.

### HF series

- Storing points: a `deltaTime` (or `timestamp`) that is not a finite number, or that falls
  beyond the range the series store holds (about 292 years after the event time), is refused
  with `invalid-request-structure`; a `deltaTime` given as a string must be a plain decimal
  (`"12.5"`), as number fields already had to be (`"1e3"` or `"12abc"` were read leniently). A
  number field holding a non-finite value (e.g. `1e400` in the JSON body) is refused the same way;
  on PostgreSQL it was stored as `null`.
- An empty `points` list is refused with `invalid-request-structure` before anything is written
  (it answered `500` after the write).
- Two points with the same `deltaTime` in one request keep the last one given, on every series
  engine; on PostgreSQL the request failed with `500`.
- Querying: a `fromDeltaTime` / `toDeltaTime` given as a list or an object
  (`?fromDeltaTime[]=5`) is refused with `invalid-parameters-format`; a one-element list was read
  as a date.

### Fixed

- `callBatch` counts, in the access usage statistics (`calls`), only the calls naming an existing
  method; an unknown method name was stored as a counter key on the access.
- On SQLite cores, a type wildcard in `events.get` (`types[]=note/*`) matches only the types of
  that class: it also matched the classes starting with the same letters (`notebook/...`).
- A custom indexed account field (`custom.systemStreams.account`) with a `default` value now has
  that default indexed at registration when the field is not given; only the built-in fields'
  defaults were.
- An `accesses.update` that fails after its write (re-reading the updated access) now drops the
  access from the access cache of every worker, as a successful update does; the previous
  permissions could stay in use until the cache entry aged out. The same holds for the access
  changes made by consent (CMC) and delegation flows when the access token cannot be read around
  the write: the account's cached accesses are dropped.
- The audit record of an attachment read refused or failed before the file is opened no longer
  carries the `readToken` query parameter.
- Account deletion checks again, before anything is deleted, that the account's previews
  directory can be written: the check looked one level too deep and never fired. An account whose
  previews directory the core cannot write is now refused with an unexpected error before any
  step runs, instead of failing part way.
- An account deletion whose account removal fails no longer leaves its other removals running
  unobserved (one of them failing could end the API worker): the failure is reported once every
  removal has finished.
- A registration refused because its username was just taken no longer releases the e-mail
  address of the account that holds the name when that address is one of its verified secondary
  addresses.
- `service.assets.definitions` left unset defaulted to `<publicUrl>/www/assets/index.json`, a path
  the core does not serve (404), which broke lib-js `ServiceAssets` / the login button on fresh
  installs. The default is now the public Pryv assets
  (`https://pryv.github.io/assets-pryv.me/index.json`); a configured value is kept. The install
  wizard asks for it and writes it explicitly.
- Install wizard, dns-active: the default `auth.trustedApps` now include `https://reg.<domain>` and
  `https://access.<domain>`; lib-js `Service.login` from Node sends the register URL as `Origin`
  and was refused on a fresh install.
- `events.get` bounds on account events (`:_system:` / `:system:` streams) now match the other
  events: `toTime` is inclusive (it was exclusive) and `modifiedSince` is strict (it was `>=`). A
  client paging with a moving `toTime` or `modifiedSince` bound could drop or repeat an account
  event sitting exactly on the bound.

### Operators

- **Backup restore refusals.** A restore (`bin/backup.js --restore`) now refuses, before writing
  anything, a backup whose manifest lists a user id or a username that is not one safe file name
  (letters, digits, `-` and `_`, 3 to 64 characters: no dot, no separator, no NUL). It stops, and
  reads nothing through it, at a symbolic link where the backup keeps its data (the `users`,
  `platform` or `register` folder, a user folder, its `attachments`, `events`, `audit` or
  `series` folder, any data file) or at a non-regular file among the attachments; the backup
  root itself may be a symbolic link. An attachment file that no event of the backup references
  is no longer restored (it was stored under an event id `unknown`); the restore logs how many
  were skipped. Backups written by the server and by the v1 migration tool restore as before.
- **File modes.** Backups are written with directories `0700` and files `0600`, plaintext and
  encrypted alike; the bundled `decrypt-backup.mjs` writes its decrypted tree the same way; the
  `bin/breach-scope.js --output` reports and the `config-to-env` env file are written `0600`
  (an existing file is changed to `0600`). Run as root (the image entrypoint), `config-to-env`
  gives the env file to the owner of the source YAML. Adjust any process that read these files
  as another user.
- **Bootstrap passphrase file.** A core joining with `--bootstrap-passphrase-file` now logs that
  the passphrase file can be deleted after a successful join (it is not removed automatically),
  and, after a failed join, that the bundle and the passphrase file are both still on disk and
  should be deleted or kept apart.
- **S3 attachments.** The S3 attachment engine refuses a user, event or file id that is not a
  single key segment (empty, `.`, `..`, or containing `/`).
- **Logs.** The request trace and the logged URLs now mask the `code` and `state` query values
  (authorization-code callbacks such as single sign-on), and the request trace prints the
  `Referer` with the same masking as the request URL. A logged parameter validation error keeps
  only each error's `code`, `path` and `param`: the rejected value (an MFA code, a phone number,
  an account field) is no longer written to the log. The API answer is unchanged.
- **Password reset budget per address.** The hourly budget of password reset requests per client
  address counts an IPv6 address toward its /64, like the other per-address budgets. Counters
  kept under the previous per-address keys expire within the hour.
- **Embedded DNS.** `reg.`, `access.`, `mfa.` and `lsc.` (cluster discovery) now answer the
  addresses of the cores not marked unavailable only. A core pre-registered by
  `bootstrap new-core` stays out of these answers until its join is acknowledged, and a core
  whose row says `available: false` (left behind, or `core.available: false`) stops receiving
  a share of the registration, login and MFA traffic.
- **System streams config.** The boot refuses a custom system stream
  (`custom.systemStreams.account` / `other`) whose id is the id of a built-in account field
  (`language`, `appId`, `invitationToken`, `referer`, `storageUsed`, `dbDocuments`,
  `attachedFiles`, `account`): the account store keys fields by that name, so the custom field
  would have written the built-in one.
- **`POST /reg/records`** (admin key) answers `400` to a body that is not an object (e.g. a form
  body whose `_json` is `null`); such a request was left without an answer.

## 2.0.0-rc.48 - 2026-10-11

Events the server writes itself now carry `created`, `createdBy`, `modified` and `modifiedBy`
(`createdBy` / `modifiedBy` read `'system'`), so `modifiedSince` syncs return them. Contains
2.0.0-rc.47 (read its notes if you have not deployed it). Operator step, once per core after the
upgrade: `node bin/events-stamp-backfill.js --dry-run` (counts the existing events written without
these fields), then the same command without `--dry-run` to stamp them (idempotent; each stamped
event is returned once by the next `modifiedSince` sync).

### Events

- Events the platform writes on the user's behalf (consent inbox copies and scope-update
  records, account e-mail records, delegation records) now carry `created`, `modified`,
  `createdBy` and `modifiedBy`, with `system` as the access id, like every other event. They
  were stored without these fields, so `events.get` returned them without the fields the Event
  schema documents as always present, and the `modifiedSince` filter never returned them.
  `createdBy` / `modifiedBy` may therefore read `system` on events, as they already could on
  accesses. Status changes the platform makes to existing events (consent request and trigger
  status, delegation records, consent withdrawals) now set `modified` and `modifiedBy: system`
  as well. Not a breaking change.
- Events moved to the parent stream by `streams.delete` (with `mergeEventsWithParent`), or left
  in their other streams (without it), now get a fresh `modified` and the deleting access as
  `modifiedBy`, so clients syncing with `modifiedSince` see the change.
- A shared-secret item consumed or discarded at retrieval records `system` as `modifiedBy`
  (retrieval carries no access); it kept the creating access before.
- **Operator step:** existing rows are repaired by `node bin/events-stamp-backfill.js`
  (`--dry-run` first; `--config <host config>` on each core of a multi-core platform; safe to
  re-run, no restart needed). Repaired events are returned once by the next `modifiedSince` sync
  of each client and get a new `integrity` value. Deleted events are left as they are; version
  rows (history enabled) are counted, not rewritten.

### Fixed

- The local `consent/scope-update-cmc` record written when a CMC relationship access is changed
  with `accesses.update` now lands on that relationship's own collectors stream
  (`<scope>:collectors:<peer>`); for a relationship under a nested scope it went to the app
  root's collectors stream, which does not exist, so `events.get` could not read it.

## 2.0.0-rc.47 - 2026-10-10

**Security release: upgrade promptly.** It contains 2.0.0-rc.46 (read its notes if you have not
deployed it). Client-visible refusals: the credential methods (`auth.login`, `mfa.recover`, ...)
answer `400` inside a batch call or over socket.io, a batch holds at most 1000 calls, `events.get`
refuses a `limit` / `skip` outside 0..100000, and `streams.get` refuses undeclared parameters.
Operator steps: new per-address limits count the client address through `http.trustedProxies`
only (behind a reverse proxy, list it there); once after the upgrade, remove the 32-hex upload
temp files earlier versions left in the OS temp dir; `bin/emails-unproved-report.js` (read-only)
lists the pending email claims that still hold an address from before this release.

### Security

- **Visible to clients:** deleting an account (`DELETE /users/<username>`) now ends the
  relationships it had with other accounts, best-effort and without ever failing or holding the
  deletion. As a delegate: on each account it controlled, its personal token (and that token's
  session), its control access and what it granted through the delegation (consent grants
  included, their requesters notified) are removed and the relationship disappears from
  `delegations.listDelegates`, so the name can be invited again; a pending invite it received is
  withdrawn. As a controlled account: each delegate's `delegations.listControlled` drops it. CMC
  relationships: each counterparty receives the `consent/revoke-cmc` a consent withdrawal sends
  and deletes the access it held for the deleted account. Before, all of these stayed live, and a
  delegate personal token kept full access to the controlled account after the delegate's
  erasure. For an account on another core the notice is sent, not awaited; the release of a
  delegation there needs that core to run this version.
- New controlled-side route `POST /<username>/delegations/controlled-side/release`
  (`delegations.releaseControl`), authenticated by a delegation control access only: ends that one
  relationship as the owner's detach would, keeping nothing (`{ released }`). The delegate's core
  sends it when the delegate account is deleted.
- **Visible to clients:** a delegation records the delegate account's id and checks it: an
  account that later holds the delegate's name is not the delegate (the controlled side refuses
  its accept and its token issuance with `delegation-delegate-mismatch`). Token issuance through a
  control access (`delegations.issueToken`) answers `410` `delegation-not-active` once the
  delegate account no longer exists (name free, or held by another account on this core), and
  the relationship turns `stale` in `delegations.listDelegates`. A `stale` relationship is never
  re-activated; `delegations.requestAttach` to its name answers `409`
  `delegation-already-exists` (`data.status: 'stale'`) until the owner removes it with
  `delegations.detachDelegate`.
- **Visible to clients:** the methods that take credentials instead of an access token are served
  over their own HTTP routes only: `auth.login`, `auth.register`, `auth.emailChallenge`,
  `auth.emailChallengeVerify`, `account.requestPasswordReset`, `account.resetPassword`,
  `account.verifyEmail`, `mfa.recover` and `sharedSecrets.retrieve` answer `400`
  `invalid-operation` inside a batch call (`POST /<username>/`) or over socket.io, before any
  check or side effect (same rule as `auth.ssoLogin` already followed). Before, any token of an
  account could drive many password guesses in one batch request. `account.changePassword`,
  `mfa.activate`, `mfa.confirm` and the other methods stay batchable.
- **Visible to clients:** a batch call holds at most 1000 calls (`400`
  `invalid-parameters-format` past it; the JavaScript library sends batches of at most 1000), a
  `callBatch` inside a batch is refused in its slot (`invalid-operation`), and the results of all
  the calls of one batch are bounded together by `limits.batch.maxTotalItems` (new setting,
  default 100000): past it the whole batch answers `413` `too-many-results`.
- **Visible to clients:** failed passwords are delayed per account, never locked out. Sign-in,
  `account.changePassword` (old password), the MFA step-up by password (`mfa.activate` over an
  enrolment, `mfa.deactivate`) and `mfa.recover` count on one tally; after
  `auth.passwordAttempts.freeFailures` failures (default 5) within `windowSeconds` (900), the next
  attempt answers `429` `too-many-attempts` with `Retry-After` and `data.retryAfterSeconds`,
  without checking the password, for `baseSeconds` (2) doubling up to `maxSeconds` (300; `0`
  disables). A success clears the tally. The tally is server-managed, like the MFA one:
  `profile.update` on the private profile refuses the `passwordThrottle` key and `profile.get`
  never shows it. A wrong step-up password no longer counts on the second-factor tally
  (`services.mfa.attempts`), a wrong step-up code still does.
- **Visible to clients:** the same failed passwords also count per client address (an IPv4
  address, or an IPv6 /64), whatever the account and across all cores: past
  `auth.passwordAttempts.perIp.maxFailures` failures (new setting, default 30) within a window of
  `perIp.windowSeconds` (900), those calls answer `429` `too-many-attempts` with `Retry-After` and
  `data.retryAfterSeconds` from that address until the window ends, without checking the
  password. Successes neither count nor clear it; `maxFailures: 0` disables it. The address
  honours `http.trustedProxies` only: behind a reverse proxy, list the proxy there, or every
  client shares the proxy's budget.
- MFA: one account holds at most `services.mfa.sessions.maxPendingPerUser` pending login
  sessions (new setting, default 5, `0` disables); a further login ends the oldest, whose
  `mfaToken` then answers `invalid-access-token`. One account can no longer fill
  `sessions.maxPending` and refuse every other account's MFA sign-in.
- `POST /reg/access`: one address (an IPv4 address, or an IPv6 /64) holds at most
  `access.maxLiveRequestsPerIp` live requests on a core (new setting, default 50, `0` disables;
  `429` `too-many-requests` with `Retry-After` past it). A request stops counting once decided,
  removed or expired. The address honours `http.trustedProxies` only: behind a reverse proxy,
  list the proxy there, or every client shares its budget. A request no poll has read yet lives
  `access.unopenedRequestTtl` seconds (new setting, default 600); the first `GET` of the request
  (by the auth page or the app) gives it the full hour, as before.
- **Visible to clients:** `events.get` refuses a `limit` or `skip` that is not an integer from 0
  to 100000 with `400` `invalid-parameters-format` (a negative or fractional value answered `500`
  with the PostgreSQL engine). A time range without `limit` still returns every matching event.
- socket.io: a namespace exists only for `/<username>` or `/<username>/<username>` (at most 128
  characters); any other name is refused before anything is created or authenticated, and a
  namespace is released when its last socket leaves (including a socket refused at the
  handshake). Messages are bounded by `socketIO.maxMessageBytes` (new setting, default 1000000,
  the former implicit value); a larger websocket message closes the connection.
- `events.get` and the deletions of `events.get` with `includeDeletions` read PostgreSQL rows
  through a server-side cursor, a batch at a time, instead of loading the whole result before
  the first byte is sent.
- `events.get`: an access's excluded streams (`none` / `create-only` permissions) stay excluded when
  they, or one of their descendants, are trashed. An event filed in both a readable stream and a
  trashed excluded stream is no longer returned, whatever the `state` parameter.
- `streams.get` refuses undeclared parameters (`400`, `invalid-parameters-format`). The accepted
  parameters are the documented `parentId`, `state` and `includeDeletionsSince` (plus `auth`, the
  access token in the query string). The undocumented `id`, `storeId` and `includeTrashed` are no
  longer accepted: use `parentId` and `state: 'all'`.
- Attachment uploads (multipart `events.create` / `events.update`): a request carries at most one
  non-file part (the event JSON) and `uploads.maxFiles` files (new setting, default 10); more is
  refused with `400` `invalid-request-structure` while the request is parsed. The size limit
  (`uploads.maxSizeMb`) now applies with its default of 50 MB when the setting is absent (before,
  an absent setting stopped the API and HFS workers at start).
- The temp files written for an upload are deleted once the request is over, whether it succeeded
  or was refused.
- OAuth2 `POST /oauth2/authorize/accept` and `/refuse` (and the third-party sign-in callback): a
  signed `state` whose signature contains a non-ASCII character is refused with `400`
  (`signed state bad_signature`); it could end the API worker process before, with no credential
  needed. An unexpected failure on an `/oauth2/*` route now answers `500` `server_error` instead of
  leaving the request unanswered.
- Passwords are hashed with a fresh salt for every hash (bcrypt, cost 10 unchanged). Before, every
  password set by one worker process during its lifetime shared one salt. Existing hashes stay
  valid and get a fresh salt on the next password change.
- `bin/backup.js --restore` refuses a backup that is not encrypted when a decryption secret was
  supplied (`--decrypt-passphrase`, `--private-key` or `PRYV_BACKUP_PASSPHRASE`), instead of
  restoring it as plaintext; `--allow-plaintext` restores it anyway, `--require-encrypted` refuses
  a plaintext backup even without a secret. Note that hybrid (`--recipient-pubkey`) encryption
  provides confidentiality, not authenticity: whoever holds the public key and can write to the
  backup destination can produce a backup that restores.
- **Visible to clients:** an `unexpected-error` (`500`) caused by a server-side fault no longer
  carries the fault's own text (file paths, database or driver messages). Its `message` is now
  `Unexpected error (ref <8 hex characters>)`; the same reference is on the server's error log
  line, next to the detail and the stack. This applies to HTTP answers, socket.io answers, batch
  call results and the audit record of the failed call. Do not parse the `message` of an
  `unexpected-error`; the `id` is unchanged. Errors raised with an explicit operator-facing message
  (for example a missing mail setup) keep their text.
- High-frequency series (`/:user/events/:id/series`, `/:user/series/batch`): a server-side fault
  answers the same `unexpected-error` (`500`) as the API. Before, the body carried
  `{ error: { id: "Error: <message>" } }`.
- Access-request keys are no longer written to the server logs: the request trace shows
  `/reg/access/***`, the hand-off fallback and consent-check failure lines name the request by a
  short digest, and logged URLs hide the `key`, `poll` and `readToken` query values. The request
  trace no longer prints the Basic-auth user name (an access token in
  `https://<token>@<user>.<domain>/` URLs); the field is always `-`.
- The API error handler answers a plain `500` when the error answer itself cannot be built,
  instead of leaving the request unanswered and ending the worker; a series route that fails with
  a value that is not an error answers `500` as well.
- An access's permissions are loaded once per access and published as a whole: concurrent
  requests and socket.io calls of the same token never see its restrictions missing (feature
  permissions such as `webhooks: forbidden`, `none` / `create-only` entries, forced streams).
  Before, with the SQLite storage engine, a socket.io client batching a namespace connection with
  calls on an open namespace of the same token could, for example, create events in a stream it
  may only read.
- **Visible to clients:** `accesses.create` refuses a chosen `token` that is the name of a built-in
  object property (`__proto__`, `constructor`, `prototype`, `toString`, ...) with `400`
  `invalid-item-id`, like the already reserved `null`, `undefined` and `*`. A request
  authenticated with such a name answers `403` `invalid-access-token` (it could answer `500`).
- Attachment read tokens (`?readToken=`) naming an unknown access answer `403`
  `invalid-access-token` instead of `500`.
- Previews follow the event's attachment: after an attachment is replaced, every preview size is
  rendered from the new file; after it is removed, or the event deleted, the previews and the
  cached copy of the file are dropped on the next preview request (the request answers as before:
  `422` without an attachment).
- Account deletion erases the high-frequency series stored under every name of the account: its
  current username and each alias, former usernames included (a username change keeps the former
  name as an alias, and the series written before the change stay under it). Before, only the
  series of the name the deletion was addressed by were erased: a deletion addressed by an alias
  or a former username left all of them, and a deletion after a username change left those
  written before it; a later account registered under that name could reach them.
- `events.delete` of a series event erases its points under every name of the account, so the
  points written before a username change go as well.
- A username change destroys the pending password-reset requests of the former name, and account
  deletion those of the username and of every alias. Before, a reset token requested under a
  former name stayed valid for its hour and, once that name was registered again, reset the
  password of the new account.
- **Visible to clients:** an address added with `account.update` `emails.add` (status `pending`)
  no longer reserves the address on the platform until it is verified. Another account may
  register with it, request a registration code for it (`auth.emailChallenge` answers `200`, no
  longer `409`) or add it too. The first verification takes the address; a verification link for
  an address another account now holds answers like any invalid link (`401`
  `invalid-access-token`) and leaves the entry `pending`. Adding an address another account
  registered or verified still answers `409` `item-already-exists`. Before, any account could hold
  up to `account.maxEmails` addresses it never proved, with no expiry, and lock their owners out
  of registration.
- **Visible to clients:** when `account.emailVerification.requireAtRegistration` is `true`,
  `account.update` with `email` (the legacy primary field) only accepts an address already
  verified on the account, otherwise it answers `400` `invalid-operation`. To change the primary
  address: add it (`emails.add`), verify it, then set it with `emails.setPrimary` (or the legacy
  `email` field). Sending the current address unchanged is still accepted. With the setting off
  (default), the legacy field behaves as before.
- Two accounts setting the same email address (or another unique account field) at the same time
  can no longer both succeed: one gets `409` `item-already-exists` and keeps its previous address.
  Before, the later write replaced the earlier one, leaving two accounts on one address and the
  loser without a reservation for its previous one.
- A registration that fails after its checks passed (for example because its address was taken in
  the meantime) releases the username and the values it had reserved; on a multi-core platform the
  username stayed reserved, so the same name could not be registered again.

### Fixed

- Account deletion (`DELETE /users/:username`) took minutes on a core that is not the platform
  database leader: the erasure read the platform's access index one row per request, and a
  follower forwards each read to the leader (about 4 minutes for 2000 rows across regions). It now
  reads the index in one query; the result is unchanged.
- dns-active core with the default `core.id: single`: requests to the core's own host
  (`https://single.<domain>/`, the URL the register gives for its users) were read as a username,
  so root routes such as account deletion answered 404 there. The core id is now always left alone
  by the username-in-host rewrite.

## 2.0.0-rc.46 - 2026-10-10

**Security release: upgrade promptly.** Before restarting a dns-active core, check its stored DNS
records with `node bin/dns-records.js list` (see "Security" below). If you have not deployed
2.0.0-rc.45 yet, read its notes too: this release contains it.

### Security

- Attachments: stricter parameter validation for `events.create` and `events.update`
  (attachments come from multipart uploads on the REST routes; the `events.update` parameters
  accept only `id` and `update`).
- Embedded DNS server: stricter request validation, size-limited responses (TC over UDP), bounded
  TCP connections (`dns.tcpMaxConnections`, default 64) and validated stored DNS records. Stored
  records are normalised (lowercase, no trailing dot) when loaded; a record that still does not
  validate is not served and is named once in the master log (`DNS: stored record "<name>" is not
  served: ...`): check `node bin/dns-records.js list` before restarting. On the first boot of a
  dns-active core, a `dns.publicIp` that is not an IPv4 address stops the boot with a FATAL line.
- Stored DNS records hold at most 32 values per key (`a`, `aaaa`, `txt`) and 64 values per
  subdomain; a larger record is refused like any other invalid record (`/reg/records`: `400`).
- `events.get` never returns events of internal plugin streams, whatever stream ids are queried.
- socket.io: a call whose reply argument is not a function is answered without affecting the
  server.

### Audit

- `audit.onUserDelete: keep` now keeps the per-user audit on the SQLite audit engine too: it was
  erased with the account's directory, so `keep` behaved like `erase` there. On account deletion
  the audit database file stays at its path in the user directory, readable by user id, and
  everything else in the directory is removed (the PostgreSQL audit engine already kept the rows).
  `erase` (default) is unchanged. Reported in open-pryv.io#154.

## 2.0.0-rc.45 - 2026-10-09

**Upgrade promptly: this release carries security fixes, and two changes can stop a core or a client.**
Before restarting each core on the new code, run `node bin/check-config.js` with your `--config`
override: a node with `core.ip` set and no `storages.engines.rqlite.tls` now refuses to start (see
"Multi-core"). Clients that turn MFA off or replace an enrolment must send the step-up (see "MFA").

### MFA (BREAKING)

- **Security.** MFA: the step-up is always required. `mfa.deactivate`, and `mfa.activate` when the
  account already has an active enrolment, need the account password or a code of the current
  factor in the body, `{ password }` or `{ code }`; without it: `400`, `data.id:
  'step-up-required'`. The one-release opt-out `services.mfa.stepUp.required` is removed: the key
  is no longer in the default configuration, and a configuration that still sets
  `services.mfa.stepUp` (any value) boots with a warning saying the setting is ignored. Clients
  that relied on it must now send the password or a current-factor code to `mfa.deactivate` and
  to `mfa.activate` over an active enrolment. A confirmation (`mfa.confirm`) is now always refused
  when the account's enrolment changed after its `mfa.activate`.

### Multi-core (BREAKING)

- **Security.** A multi-core node (`core.ip` set) that runs its own rqlited and has
  `storages.engines.rqlite.tls` unset now refuses to start; it was a boot warning. Its Raft port
  listens on all interfaces, so without TLS any host that reaches it could join or address the
  cluster. The boot validation reports it at `storages:engines:rqlite:tls` and
  `bin/check-config.js` reports it as a problem. To fix: on the CA-holder core run
  `node bin/bootstrap.js init-ca-holder`, which issues its node certificate and sets
  `storages.engines.rqlite.tls`; cores that joined with a bootstrap bundle already have it (see
  `SINGLE-TO-MULTIPLE.md`). **The rule applies to any node with `core.ip` set, single-core
  included:** a single-core dns-active node that set `core.ip` for its A record must remove it and
  set `dns.publicIp` instead (the core's A record falls back to it). Run `node bin/check-config.js`
  with your configuration on every core before restarting on this version (it exits 1 on this
  problem). Unchanged: nodes without `core.ip`, `storages.engines.rqlite.external: true` and the
  PostgreSQL platform engine.

### Webhooks

- **Accesses: `webhooks` feature permission.** An app or shared access carrying
  `{ feature: 'webhooks', setting: 'forbidden' }` cannot create, update or test webhooks
  (`403 forbidden`); it can still list and delete the ones it owns, and a webhook it owns no
  longer fires. Every access it creates carries the same entry (a child asking for `allowed` is
  refused). Without the entry nothing changes. Meant for tokens handed out publicly (shared
  links, public apps); the consent screen of the account web app shows the entry.
- **Security.** `webhooks.get` with a shared access lists only the webhooks that access created, as
  app accesses already did (and as `webhooks.getOne`, `update` and `delete` already required); it
  listed every webhook of the account.

### Login

- `POST /<user>/auth/login` no longer sets the legacy signed `sso` cookie, and
  `POST /<user>/auth/logout` no longer clears it. Nothing read it since `GET /auth/who-am-i` was
  removed (it still answers `410`). The `auth.ssoCookieDomain` and `auth.ssoCookieSignSecret`
  settings are ignored: a configuration that still sets them boots unchanged. Unrelated to the
  OpenID Connect sign-in (`sso.*`).
- A login of an MFA-enrolled account that fails after its session was opened (its MFA session
  ended before the login completed) now ends that session; the access token was never returned,
  and it no longer stays valid until the session expires.

### Registration

- Admin pre-registration (`POST /system/users/validate`) now consumes invitation tokens and refuses
  reserved names. The token is consumed atomically once every check has passed (a refused request
  leaves it usable), so it can no longer be used again, here or on `POST /users`; here an already
  consumed token answers `400`, `invitationToken-invalid`. A reserved name answers `400`, `item-already-exists`, with
  `data.username`, as a taken name does. A request without a `username` answers `400`,
  `invalid-parameters-format`.
- Admin pre-registration (`POST /system/users/validate`): when the reservation of one unique field
  is refused (taken in between by a concurrent request) or fails, the fields the request had
  already reserved are released; they stayed reserved and blocked those values for every other
  registration.

### Admin API and tools

- `DELETE /system/users/<name>/mfa` addressed by an alias of the account: the e-mail notice now
  names the account by its username; it named the alias.
- `bin/access-scope-audit.js` with the SQLite audit storage no longer creates an empty audit
  database for an account that had none; such an account is read as having no audit records.

### Streams

- `streams.update`: an access holding `manage` on a stream, without a `*` grant, can rename that
  stream and the streams below it; it got `403 forbidden`. Moving a stream (a `parentId` different
  from the current one) still needs `manage` on the target parent, or on `*` to move it to the root.

## 2.0.0-rc.44 - 2026-10-08

**Upgrade promptly: this release carries security fixes, and some change the MFA and API contract.**
Read "MFA and API contract" below. Before restarting each core on the new code:

- run `node bin/check-config.js` with your `--config` override: it reports a PostgreSQL series
  engine paired with a SQLite base engine and checks the new `services.mfa` keys (the boot also
  checks `webhooks.allowedPrivateHosts` and `webhooks.requestTimeoutMs`);
- run `node bin/mail.js templates validate`;
- `in-process` mail on a platform already seeded: add the new `mfa-change` template, on one core
  (templates are platform-wide), for `en` and `fr`, `subject` and `html`:
  `node bin/mail.js templates set mfa-change <lang> <part> --file components/mail/templates/mfa-change/<lang>/<part>.pug`,
  then `node bin/mail.js templates validate`. `microservice` / `mandrill` operators create the
  `mfa-change` template on their side;
- update the account web app (`app-web-user-account`) at the same time: it sends the step-up that
  `mfa.deactivate` and `mfa.activate` now require.

### MFA and API contract (BREAKING)

- **Security.** Step-up on MFA changes: `mfa.deactivate`, and `mfa.activate` when the account
  already has an active enrolment (it replaces it), need the account password or a code of the
  current factor in the body, `{ password }` or `{ code }` (a TOTP code, consumed: it cannot be used
  again; an SMS enrolment steps up with the password). Neither or both: `400`, `data.id:
  'step-up-required'`; a wrong one: `403 invalid-step-up`, counted on the per-account failure
  backoff (`services.mfa.attempts`). `services.mfa.stepUp.required: false` restores a personal token
  alone, with a warning at every boot: a migration opt-out for this release only, to be removed in a
  later one (set the same value on every core). The `mfa.deactivate` body is now validated
  (`password` and `code` only). A confirmation (`mfa.confirm`) is refused when the account's
  enrolment changed after its `mfa.activate`: start again with `mfa.activate`.
- **Security.** Login of an account enrolled in an MFA method that is not active on the server
  (`auth.login`, SSO login) is refused with `403 mfa-method-inactive`, before any session or access
  is written; each refusal is logged (at most once per user every 10 minutes). Before, such an
  account logged in with its password only. `services.mfa.allowLoginWhenMethodInactive: true`
  restores that, with a warning at boot and at each such login. With PostgreSQL, the boot warns when
  SMS enrolments exist while SMS is not active. **Migration:** a deployment on the legacy
  `services.mfa.mode` (`single` / `challenge-verify`) must set `services.mfa.methods.sms.active: true`
  (with `methods.sms.mode` and its endpoints) before removing `mode`, otherwise its SMS-enrolled
  users can no longer log in.
- **Security.** SMS enrolment and codes are validated: `mfa.activate` (SMS) takes `phone` in E.164
  form plus only the keys listed in `services.mfa.methods.sms.contentKeys` (new, default `[]`; falls
  back to a legacy `services.mfa.sms.contentKeys`), all strings, 256 bytes in total; any other key
  is refused, and a TOTP enrolment takes none. `mfa.confirm` and `mfa.verify` require `code` (4 to
  10 digits). Placeholders in the provider request templates are substituted once (a value is never
  expanded again) and encoded for where they land (URL-encoded in URLs, JSON-escaped or form-encoded
  in bodies; a header value that is not printable ASCII is refused).
- **Security.** SMS codes generated by the server (`single` mode) have 6 digits
  (`services.mfa.methods.sms.codeLength`, 4 to 10) and are accepted for 300 s
  (`services.mfa.methods.sms.codeTtlSeconds`); a code belongs to its pending MFA session, is single
  use and is replaced by a new challenge. A code sent before the upgrade is no longer accepted: sign
  in again. The legacy `mode` reads these keys from the legacy `services.mfa.sms` block first.
- **Security.** SMS send limits, in both modes (login challenge, `mfa.challenge` re-send, SMS
  `mfa.activate`): `services.mfa.methods.sms.sendLimits` with `minIntervalSeconds: 30` (per MFA
  session), `perUserPerHour: 5` and `perDestinationPerDay: 10` (per phone number, across users); `0`
  disables a limit (boot warning). Over a limit: `429 too-many-attempts`, `data.retryAfterSeconds`
  and `Retry-After`, and nothing is sent. A login refused there, at the cap on pending MFA sessions
  below, or by a failing SMS provider writes no session and no access. A user has one pending
  enrolment at a time: a new `mfa.activate` invalidates the earlier one once its first challenge is
  sent (a refused activation leaves the earlier one usable).
- **Security.** Challenge-verify providers: a verify succeeds on
  `services.mfa.methods.sms.endpoints.verify.success: { jsonPath, equals }` (a 2xx JSON answer whose
  value at `jsonPath` strictly equals `equals`). Without it, only an empty 2xx answer (for example
  `204`) is a success and a 2xx with a body is refused; the boot warns while it is missing. Set it
  if your provider answers `200` with a body. Provider errors no longer carry the provider's answer
  (the log names the host and status).
- **Security.** Pending MFA sessions: at most `services.mfa.sessions.maxPending` (new, default
  10000, `0` for no cap) per core; past it, a login or an activation that needs one answers
  `429 too-many-requests`. A session's lifetime (`services.mfa.sessions.ttlSeconds`) is fixed when it
  opens: attempts and re-sent challenges no longer extend it. An `mfaToken` is only accepted on its
  own account's path (`mfa.confirm`, `mfa.challenge`, `mfa.verify`). A login session is refused
  (`401 invalid-access-token`) once the enrolment it was opened against was replaced, turned off or
  recovered: log in again.
- **Security.** `streams.delete` of a trashed stream (the deletion itself) by a non-personal access
  needs manage rights on every stream of its subtree, and, with `mergeEventsWithParent=true`, rights
  to create events on the parent; otherwise `403`.
- **Security.** Webhooks: `webhooks.create` accepts `url` and `scopes` only (any other field is
  refused). The `url` must use https or http, carry no credentials and hold at most 2048
  characters. At each call the host is resolved, and the call is refused when an address is
  loopback, private, carrier-grade NAT, link-local (cloud metadata included), unique-local IPv6,
  unspecified, multicast or otherwise reserved, unless the host is listed in
  `webhooks.allowedPrivateHosts` (new, default `[]`: host names, IPs or CIDR ranges, checked at
  boot). Redirects are not followed (a 3xx counts as a failure), the answer body is not read, and a
  call without an answer within `webhooks.requestTimeoutMs` (new, default 10000) fails.
  `webhooks.test` answers the same error (`unknown-referenced-resource`) whatever the failure (the
  reason is logged). `webhooks.update` accepts `state` `active` or `inactive` only. Operators whose
  webhook receivers are on a private network: list them in `webhooks.allowedPrivateHosts`.
- **Storage.** A PostgreSQL series engine with a SQLite base engine is refused at boot and by
  `bin/check-config.js` (this pairing booted, then failed every series call and account deletion).
  `storages.series.engine` defaults to `postgresql`: a SQLite deployment must set
  `storages.series.engine: sqlite` (or `influxdb`).

### MFA: change notices and audit

- The account's address gets an e-mail notice when its MFA is enrolled, replaced, turned off,
  removed with a recovery code or reset by the admin (`system.deactivateMfa`): template
  `mfa-change` (`services.email.mfaChangeTemplate`, en and fr bundled), on by default, off with
  `services.email.enabled.mfaChange: false`. Best-effort: sent only when mail is configured, a
  delivery failure never fails the MFA call. The template gets `USERNAME`, `MFA_CHANGE` (`enrolled`,
  `replaced`, `deactivated`, `recovered` or `deactivatedByAdmin`) and one flag per change
  (`MFA_ENROLLED`, `MFA_REPLACED`, `MFA_DEACTIVATED`, `MFA_RECOVERED`, `MFA_DEACTIVATED_BY_ADMIN`).
- New audit actions in the account's trail: `mfa.recovered` (`mfa.recover`) and
  `mfa.deactivatedByAdmin` (`system.deactivateMfa`).
- `mfa.recover` refuses a body `username` other than the account of the request path (invalid
  credentials).

### Mail templates

- The template validator (`bin/mail.js templates validate`, and the check before use) accepts the
  output of a plain string literal without interpolation: `= 'text'`, `= "text"` and
  `` = `text` `` (no `${`, `#{` or `!{` inside).

### Fixes

- **Fix.** SQLite engine: a worker no longer keeps serving a user's series, audit / events or base
  storage file after another process deleted or replaced it (account deletion, restore); new points
  were written into the removed file and lost. Concurrent logins no longer create two personal
  accesses with the same name. Account deletion no longer leaves an empty user directory.
- **Fix.** HF series queries with a time bound beyond the range a series can store no longer fail:
  such a `fromTime` selects nothing and such a `toTime` adds no condition.
- **Fix.** `bin/hfs-duration-repair.js` no longer fails on the oversized durations it repairs with
  PostgreSQL or InfluxDB series, and an event whose check or write fails is listed (with the error
  kind) and skipped instead of stopping the run. If it failed on your platform, run it again:
  `--dry-run` first, then without the flag.
- **Fix.** `bin/access-scope-audit.js` no longer fails on an app access whose permissions name an
  audit stream.
- **Fix.** `bin/hfs-author-scrub.js` reads the events page by page (`--page-size`, default 1000)
  instead of loading them all, and also rewrites deleted events that kept the author. If you ran it
  before, run it again once with `--dry-run` after upgrading.

### Welcome mail: "verify my email" link

- When verification is not required at registration
  (`account.emailVerification.requireAtRegistration: false`), the founding address of a new account
  is not proved. The welcome mail now carries a link to prove it, the same link the verification
  mail sends: the server mints a verification token for the founding address (its hash is stored,
  the token itself only travels in the mail) and passes **`VERIFY_LINK`**, plus `VERIFY_URL` and
  `VERIFY_TOKEN` (the page and the code to paste when a mail client breaks the link, as in the
  verification mail), to the `welcome-email` template. The bundled templates (en, fr) show a
  "Verify my email address" block only when `VERIFY_LINK` is set.
- No link when the address was proved by code at registration, or when the verification mail is
  off (`services.email.enabled.verifyEmail`, `auth.emailVerificationPageURL`): one welcome mail, no
  separate verification mail, in every case.
- **Upgrading an `in-process` deployment (the default method): the link does not show until the
  stored template is updated.** The bundled templates are copied into PlatformDB only on a first
  boot with no template stored, so an existing platform keeps its current `welcome-email`. Re-set
  it from the bundled files, on one core (templates are platform-wide):
  `node bin/mail.js templates set welcome-email en html --file components/mail/templates/welcome-email/en/html.pug`
  and the same for `fr` (or add an `if VERIFY_LINK` block to your own stored template). Then run
  `node bin/mail.js templates validate`.
- **Operators with their own `welcome-email` template** (`microservice` / `mandrill` delivery): add
  a block on `VERIFY_LINK` (a conditional on the merge variable) to show the link; without it, the
  mail is unchanged.
- **Fix.** `services.email.enabled: false` (the boolean form) now also turns the welcome mail off;
  only `enabled: { welcome: false }` did.
- The token lives `account.emailVerification.tokenMaxAgeMs` (default 24 h). When it has expired, the
  account page's "resend verification" sends a fresh link; the resend cooldown starts with the
  welcome mail.

### Account email: verification state readable by apps

- An access that can read `:system:email` (an app granted "Read Email", or a personal token) can
  now **ask** for the verification state of that address: `events.get` on `:system:email` with
  `types: ['verification/email']` (or `verification/*`, or both types to get the address too)
  returns, in that stream, a read-only event of type `verification/email`, id
  `:system:emailVerification`, content `{ verified, method, verifiedAt }`; `events.getOne` on that
  id returns it too. **A read without `types` is unchanged**: it still returns the single
  `email/string` event, so existing readers of the stream are not affected.
  - `verified` describes the address currently in the `email/string` event, and is true only when
    its ownership was **proved**: `method` is `email-link` (the holder clicked a mailed link),
    `email-code` (pasted a mailed code at registration) or `operator`. `registration` (the founding
    address, not proved) and `legacy` (set without proof) read as `verified: false`.
  - When the primary address changes, the event follows the new address (an unproved new primary
    reads `verified: false`); it is never removed while an address exists.
  - It is derived at read time, never stored, and cannot be created, updated or deleted. It has no
    history. Its `time` is the address event's (when both types are requested, the address comes
    first); its `modified` moves when the address or its proof changes.
- **Disclosure.** Apps granted "Read Email" before this release can also ask for the proof state of
  the address (the method and date, never the other addresses of the account), without new consent.
  Operators who want the consent text to say so can rename the email field's `name` in
  `custom.systemStreams`.
- Proving an address (`account.verifyEmail`), changing the primary (`account.update` with
  `emails.setPrimary`) and any account-field update now also notify `eventsChanged` (socket.io), so
  an app watching events sees the change.
- The new types `verification/email` and `email/string` are in the event-types dictionary.

### Events

- **Fix.** `skip` and `limit` were ignored by `events.get` when every requested stream is an account
  field stream (for example `streams=[":system:email"]&limit=1`).
- **Fix.** A class wildcard in `types` (for example `email/*`) now matches account events; it
  matched none before (exact types did).

- **Fix.** Account events (`:_system:language`, `:system:email` and the other account fields) now
  carry the time their value was set: `time` and `modified` are the time of the current value,
  `created` the time of the field's first value (`createdBy` and `modifiedBy` both name the author
  of the current value). They used to report the time of the read, so `modifiedSince` always
  matched them (an incremental sync fetched them on every call), a `fromTime` / `toTime` window
  ending before the read never did, and their `integrity` changed on every read. Their `integrity`
  is now stable across reads (it changes once, with this upgrade).
  - Consequence for exports by time window, such as `@pryv/account-backup`'s initial run (one
    request per month, up to the run's start): they now include the account events. Before, the
    account fields that exist only as events (operator-declared fields) were missing from a backup
    that never ran incrementally (`account.json` still carried the language and email).

### Docker images

- The encryption-at-rest variant `pryvio/open-pryv.io-encrypted` is now published for `linux/amd64`
  and `linux/arm64` under the same tag, like the stock image.

## 2.0.0-rc.43 - 2026-10-07

**Upgrade promptly: this release carries security fixes, and some need operator attention before
the restart.** Read "Configuration" and "Multi-core" below. Before restarting each core on the new
code: run `node bin/check-config.js` (with your `--config`) and, on every core (single- and
multi-core), `node bin/mail.js templates validate`; after upgrading, see "Operator tools".

### Configuration: the production layer carries deployment-neutral settings only (BREAKING)

- `config/production-config.yml` (added under your override when the server runs with
  `NODE_ENV=production` and no `--config`, as the Docker image does) no longer carries
  platform-specific values. If your deployment relied on it, set these in your own override or
  environment before upgrading: `auth.adminAccessKey`, `auth.filesReadTokenSecret`,
  `auth.trustedApps`, `auth.passwordResetPageURL` (unless password-reset mail is off),
  `auth.emailVerificationPageURL` (otherwise email verification stays off, with a boot warning), and
  `services.email` (the Mandrill default is gone; the default is `in-process`, which needs
  `services.email.smtp.host`). `bin/check-config.js` reports which base layer the server adds.
- **Security.** `auth.trustedApps` is required (boot refuses a missing, empty or unparsable value) and
  is matched as origins: scheme, host and port are compared, paths are ignored, and `*` is only
  accepted as a whole leading label (`https://*.example.com` matches its subdomains, never
  `example.com.other.net`). A trailing `*` from older configs still works and means "any port".

### Accounts and sessions

- **Security.** Password reset: requests are throttled (per account 1 per minute and 5 per day, per
  client address 20 per hour; `429 too-many-attempts` with `Retry-After`); reset tokens are stored
  hashed, are single use, one per account (a new request invalidates the previous link; a reset
  refused by the password rules needs a new link); links mailed before the upgrade must be requested
  again. A completed reset revokes every personal session and personal access of the account
  (including delegated ones; apps sign in again); a password change revokes the account's other
  personal sessions (delegated ones included: the delegate's next token request issues a new one)
  and pending reset links.
- **Security.** Logs: error logs keep the request body's keys and a few harmless values, never
  credential values; credential keys are masked wherever they are logged, and URL redaction covers
  current access tokens and one-time link tokens. Check the retention of logs written by earlier
  releases (they may hold reset tokens or passwords from refused requests).
- **Security.** Cached accesses expire after `caching.accessMaxAgeSeconds` (new, default 60 s); a
  worker follows a user's invalidations before reading its accesses, keeps following them across
  stream writes and flushes its caches when the pub/sub connection comes back; account deletion
  always broadcasts its cache invalidation. The socket.io revalidation reads storage.
- **Security.** A personal session with no account is refused; a refused access keeps its id in the
  audit trail and in `Pryv-Access-Id`.
- `backloop` is a reserved username (it was a test-only registration path); invitation tokens are
  claimed atomically (one registration per token) and given back if the registration fails;
  `POST /access/invitationtoken/check` answers errors instead of stopping the worker.

### Accesses and events

- **Security.** A shared access created or widened by an app (or a shared access) carries the
  creator's narrower rules for the sub-streams it covers, so it never reaches more than its creator;
  those entries appear in the created access's `permissions`. `bin/access-scope-audit.js` reports
  existing accesses that reach further (read only).
- **Security.** Reads of a single event (`events.getOne`, attachments, previews, HF series) apply the
  exclusions `events.get` applies: an app or shared token gets `403` for an event it cannot list.
- **Security.** App and shared tokens can no longer update events of the CMC inbox or internal
  streams, move events into or out of them, change a CMC event type, nor create internal events
  outside their own capability's responses stream (`403`, `data.id: 'cmc-protected-event-write'`);
  CMC content is validated, and the counterparty sender re-stamped, on update as on create.

### MFA

- **Security.** `mfa.verify` and `mfa.confirm` reserve their attempt on the MFA session and on the
  account before the code is checked: parallel attempts cannot exceed the limits; an attempt that
  keeps losing to concurrent ones is refused with `429`.

### Admin key and multi-core (BREAKING for some multi-core setups)

- **Security.** The admin key is compared in constant time everywhere, is read only from the
  `Authorization` header on `DELETE /users/:username` (no `?auth=`, Bearer or Basic form), and failed
  attempts are logged with the client address. `/reg/records` answers `404` to a missing or wrong key,
  like the other admin routes.
- **Security.** rqlite's HTTP API binds to loopback (`127.0.0.1:<port>`) on every core; set
  `storages.engines.rqlite.httpBindAddr` to expose it (boot warning). `storages.engines.rqlite.url`
  must point at the local loopback (`http://127.0.0.1:<port>`; `localhost` may resolve to `::1` on
  some hosts) unless `httpBindAddr` is set to the same address; `bin/check-config.js` warns
  otherwise. Anything reaching a peer's rqlite HTTP port stops working; cores never need it (writes
  and reads reach the leader over Raft).
  `bootstrap.js promote-core` now needs `--target-applied-index <n>` (read on the target with
  `bootstrap.js applied-index`) or `--force`. A multi-core core without
  `storages.engines.rqlite.tls` logs a boot warning (a later release will refuse it).
- **Security.** Mail templates stored in the platform database are validated against a safe subset
  before use (invalid ones are skipped and listed at boot; `bin/mail.js templates validate` lists
  them); resource inlining is off, and CSS from `<style>` blocks is no longer inlined into elements
  (inline `style` attributes are unaffected).
- **Security.** Core ids must match `[a-z0-9][a-z0-9-]*` and core URLs must be https origins
  (`cluster.allowInsecurePeerUrl` for development only); core-to-core calls time out and refuse
  redirects; `/system/users/validate` refuses an unknown or malformed core.
- **Security.** Joining a core: the joiner stages the bundle's files and moves them into place only
  after an accepted acknowledgement, which is bound to the joiner's certificate fingerprint and
  checked before the token is consumed (every refusal is `401 ack-refused`, the reason is logged on
  the issuing core). `new-core` refuses an existing id unless `--replace`. A delivered bundle plus its
  passphrase is equivalent to the admin key plus a cluster identity, and `revoke-token` does not undo
  it: see SINGLE-TO-MULTIPLE.md, "If a bundle may have been exposed".

### Operator tools

- `node bin/platform-backloop-cleanup.js` (report, then `--apply`): removes platform rows a former
  test-only registration path left (once per platform).
- `node bin/access-scope-audit.js [--user u]`: reports accesses that reach further than their creator.

### Events: integrity verifies with a fractional duration

- **Fix.** An event created or updated with a fractional `duration` (e.g. `0.1` with a `time` around
  1.7e9) carried an `integrity` hash that never verified: the stored end time cannot hold
  `time + duration` exactly, so the duration read back differs slightly (`0.0999999046…`) from the one
  that was hashed. The hash is now computed over the duration as it is read back. The value returned
  is unchanged (it already was the read-back one). Events written by earlier releases keep their
  failing hash until rewritten: `bin/integrity-check.js` reports them, and any `events.update` of
  such an event recomputes its hash.

### HF series: repair tool for oversized durations

- **Fix.** `bin/hfs-duration-repair.js` repairs the series events written by releases before
  2.0.0-rc.40, whose `duration` held nanoseconds (one second of data gave 1,000,000,000 s): they
  matched every later time-range query and many carried an integrity hash that did not verify. The
  tool finds the series events that end more than a day in the future, reads each series' last point
  from the series storage and sets the duration to that extent, through the regular write path (the
  integrity hash is recomputed and verifies). An event whose series holds no point at the stored
  extent is reported and left as is. `modified` is refreshed so syncing clients fetch the corrected
  event; `modifiedBy` is kept; version history, where kept, is not rewritten.
- **Operators:** after upgrading, once per core: `node bin/hfs-duration-repair.js --dry-run`, then
  without the flag. The core may keep running. Safe to re-run. Docker:
  `docker exec -u node <container> node bin/hfs-duration-repair.js --dry-run`. A multi-core joiner
  started with `--config config/host-config.yml` passes the same flag. `--user <username>` limits the
  run to one account. The tool needs the series storage and refuses to run without it.

### Let's Encrypt: the contact email is optional

- **Change.** `letsEncrypt.email` is no longer required when `letsEncrypt.enabled` is true: without
  it the ACME account is registered with no contact, which ACME allows. Let's Encrypt stopped sending
  expiry emails in June 2025 and no longer stores the address. The default is now `null` (was the
  `REPLACE ME` placeholder); boot validation and `check-config` stop asking for it, and the `init`
  wizard's email question (answer key `le.email`) can be left empty.
- An existing account keeps the contact it was registered with; nothing changes for configured
  installs. Setting or changing `letsEncrypt.email` later does not update an account already
  registered.
- Embedded DNS (`dns.active`): the SOA admin falls back to `admin@<domain>` unless
  `letsEncrypt.email` holds an address; before, an unset email published the `REPLACE ME`
  placeholder as the SOA admin.

## 2.0.0-rc.42 - 2026-10-07

**Docker operators: before upgrading, check that `storages.engines.sqlite.path` points at a mounted
volume** (see "Docker image: refuses a user data root" below); the image now refuses to start
otherwise. Native installs: move to Node 24.18.1.

### Install wizard: the launcher survives a reboot, the config is private

- **Fix.** The `run-pryv.sh` launcher written by `init` now starts the container with
  `--restart unless-stopped` and `--stop-timeout 30`: before, the platform stayed down after a host
  reboot, and Docker's default 10 s stop could cut the platform database's snapshot short (the
  server needs up to 30 s, see INSTALL.md). The "Start the server" command the wizard prints carries
  the same flags.
- **Security.** `pryv-config.yml`, which holds the admin key and the other generated secrets, is now
  written with mode 0600 instead of 0644 (also when overwritten with `--force`). When the wizard runs
  in the image, the file belongs to uid 1000, the user the server runs as: editing it on the host
  then needs root (or uid 1000). The manual `docker run` examples in INSTALL.md carry the same two
  flags as the launcher.
- **Operators with an existing install:** `chmod 600 pryv-config.yml` (and, for the non-root image,
  `chown 1000:1000 pryv-config.yml`), and add the two flags to the `docker run` line of your
  `run-pryv.sh` by hand. Do not re-run `init --force` for this: it generates new secrets.

### Docker image: refuses a user data root on the container's own filesystem

- **Fix.** `production-config.yml` carried `${PRYV_DATADIR}` / `${PRYV_LOGSDIR}` placeholders that
  nothing ever expanded, so the documented plain-Docker and Dokku forms failed at boot unless the
  override restated both keys. They are gone (previews and the error log default under
  `var-pryv/`), and INSTALL.md now shows the override the `/app/data` mount needs:
  `storages.engines.sqlite.path: /app/data/users`, `storages.engines.filesystem.previewsDirPath:
  /app/data/previews`, and `logs.file` (off, or a path under `/app/data`). Nothing reads
  `PRYV_DATADIR` / `PRYV_LOGSDIR`; drop them.
- **Safety, BREAKING for installs already losing data.** Inside the image, the server refuses to
  start when `storages.engines.sqlite.path` (per-user databases, attachments, SQLite audit and
  series) is on the container's own filesystem or on a tmpfs while an engine writes there: that data
  is lost whenever the container is recreated. `PRYV_EPHEMERAL_DATA_OK=true` lifts it for a
  throwaway container. Raw (non-Docker) installs are not checked.
- **Operators:** if an upgrade stops on this message, copy what the old container still holds before
  removing it (`docker cp <old-container>:/app/var-pryv/users /host/pryv/data/users`), then set
  `storages.engines.sqlite.path: /app/data/users` with `/host/pryv/data` mounted on `/app/data`.

### Docker image: Node 24.18.1 and current Debian security updates

- **Security.** The image moves to Node 24.18.1 (the security release of the 24.18 line; the image
  stays below 24.19, see nodejs/node#65446), installs the Debian security updates available at build
  time on top of the pinned base, and no longer ships `curl` (it was only needed to download rqlite
  during the build). A scan of the image drops from 15 critical / 92 high findings to 3 / 69; the
  remaining critical ones are in glibc (no Debian fix published yet) and in the `tar` package of the
  npm copy bundled with Node (not used by the server).
- **Operators:** native installs should use Node 24.18.1 too. Nothing in the server called `curl`;
  a script of yours that runs `curl` inside the container needs another tool (e.g. `node -e "fetch(…)"`).

## 2.0.0-rc.41 - 2026-10-07

**Upgrade promptly: this release carries security fixes.** No configuration change is needed.

### MFA

- **Security.** SMS MFA in `single` mode: the pending code is shared by the API workers and
  `mfa.verify` / `mfa.confirm` refuse unless that exact code is sent. Before, a verify could pass
  without the code. Deployments running TOTP or SMS `challenge-verify` were not concerned. Side effect
  of the fix: a correct code is no longer refused when the verify reaches another worker.
- **Security.** `mfa.activate` and `mfa.deactivate` require a personal token from the account's own
  login: a delegated personal access (account delegation) gets `403`
  `delegation-genuine-login-required`, so a delegate can no longer turn the owner's MFA off or replace
  it.

### Accesses

- **Security.** The `alias` of an access is set by the server only (`randomAlias: true`); an `alias`
  in `accesses.create` is refused with `403`. Deleting an access releases its alias only when it is
  one of the same account's aliases.
- **Security.** A delegated personal access sees the `token` (and `apiEndpoint`) of itself and of the
  accesses it created only, in `accesses.get`, `accesses.getOne` (and its history),
  `accesses.update` and `accesses.checkApp`; the owner's own tokens are not returned to it. An app
  authorised through a delegated session therefore gets an access of its own (removed with the
  delegation) instead of the one the owner granted.

### Sessions and account deletion

- **Security.** Login sessions record the account they belong to: a session is reused at login, and
  accepted, only for that account. A session left under a username by a former owner of that name is
  never handed to the account that holds the name now. Existing sessions keep working; the next login
  of each app opens a new one, and a delegate's token issued before the upgrade is replaced once, the
  next time it is issued.
- **Security** (deployments that list `personalToken` in `user-account.delete`). A personal token only
  deletes its own account, whatever the transport (batch calls and socket.io included), and an access
  that failed its checks (logged out, expired) can no longer delete the account.

### Docker image: the server runs as a non-root user

- **Security (hardening).** Every process in the container (master, workers, previews, rqlited) ran
  as root. The server now runs as the image's `node` user (uid/gid 1000), with
  `CAP_NET_BIND_SERVICE` as its only capability, so ports 53, 80 and 443 still bind. The container
  still starts as root: the entrypoint hands the data directories (`/app/var-pryv`, `/app/data`,
  `/app/pryv/data`, `/etc/pryv/tls`, `/var/lib/pryv`, plus `PRYV_OWNED_DIRS`) to `node`, then drops
  (no new privileges). The cluster CA stays root's. The wizard modes (`init`, `check-config`,
  `config-to-env`) and other pass-through commands are unchanged.
- **Operators:** no action for the documented layouts: files written by earlier images are handed to
  `node` at the first start (back up the data first, as for any upgrade). Data placed elsewhere by
  `override-config.yml` needs `PRYV_OWNED_DIRS`; files the server only reads (config, a custom TLS
  key) must be readable by uid 1000; run one-shot tools with `docker exec -u node` (`bin/bootstrap.js`
  stays root); start the server as `node bin/master.js …`, not through `sh -c`; with
  `--cap-drop ALL`, keep `CHOWN`, `DAC_OVERRIDE`, `SETUID`, `SETGID` (and `NET_BIND_SERVICE` for a
  port below 1024 under host networking); on Kubernetes, `runAsNonRoot: true` needs
  `runAsUser: 1000`. `PRYV_RUN_AS_ROOT=true` restores the previous behaviour. INSTALL.md,
  "Container user".
- Join tokens written by `bin/bootstrap.js` running as root are handed to the owner of their
  directory, so a server running as another user can consume them.

### Docker image for linux/arm64

- `pryvio/open-pryv.io` is published for `linux/amd64` and `linux/arm64` under the same tag (built
  natively on each architecture). The encryption-at-rest variant stays `linux/amd64` only for now.
- The install wizard's `run-pryv.sh` now publishes TCP 53 next to UDP 53 when the embedded DNS is on
  (RFC 7766 makes DNS over TCP mandatory).

## 2.0.0-rc.40 - 2026-10-07

**Upgrade promptly: this release carries several security fixes.** Before upgrading, check that
`auth.adminAccessKey` and `auth.filesReadTokenSecret` are at least 16 characters (see the last entry);
after upgrading, run `bin/hfs-author-scrub.js` once per core (see "HF series").

### accesses.update only changes the updatable fields

- **Security.** `accesses.update` accepts only `name`, `deviceName`, `permissions`, `expireAfter`,
  `expires` and `clientData`, as its schema always documented; any other field (`type`, `token`, `id`,
  `createdBy`, `alias`...) is refused with `403 forbidden` and the access is left unchanged. Before, an
  app allowed to manage an access could change those fields too.
- **Security.** A personal access is valid only with a session opened for the same account (a username
  change keeps existing sessions working).

### Registration: the user id, password hash and initial account events are the server's

- **Security.** A registration (`POST /users`, `/reg/user`, `/reg/users`) no longer takes `id`,
  `passwordHash` or `events` from its parameters; they are ignored. Creating a user whose id already
  belongs to an account is refused, and the clean-up after a failed registration only removes what that
  registration created. Custom account fields are unchanged.

### HF series: `modifiedBy` is the writing access id

- **Security.** Writing to a high-frequency series recorded the request's authorization value as the
  series event's `modifiedBy`, so any access allowed to read the event could read it. It now records the
  access id (with the caller id when one is given), like every other write.
- **Operators:** data written by earlier releases keeps those values until cleaned. After upgrading the
  code, run once per core, before restarting it:
  `node bin/hfs-author-scrub.js --dry-run` (report), then `node bin/hfs-author-scrub.js --revoke`
  (rewrite the values to access ids, then delete the accesses concerned as `accesses.delete` does:
  sessions closed, their webhooks removed, the access index updated), then restart. Add
  `--config <your host config>` where the core uses one. With the Docker image, run it inside the
  running container once it runs the new image (`docker exec <container> node bin/hfs-author-scrub.js
  --dry-run`, then `--revoke`), then restart the container. The tool prints no credential.
- The tool rewrites live events only. Event version history (kept when versioning is on) and deleted
  events whose author `versioning.deletionMode` keeps are not rewritten: revoking the access is what
  neutralises those values, so use `--revoke`.

### HF series: the event's duration is in seconds

- **Fix.** Writing points to a high-frequency series set the series event's `duration` in nanoseconds
  instead of seconds: one second of data gave a duration of 1,000,000,000 s, so the event matched every
  later time-range query, and for many such events the stored integrity did not verify. New
  writes now set the duration in seconds. Series events written by earlier releases keep the oversized
  duration (a later write never shortens it); a repair tool for them will come in a later release.

### Event ids and attachment paths

- **Security.** A client-supplied event id must be exactly one of the accepted shapes: the
  store-prefixed form was not anchored at its end, so trailing characters passed validation. As defence
  in depth, the filesystem attachment store and the previews worker refuse any id that would resolve
  outside the account's directory.

### Boot validation refuses placeholder secrets

- **Security, BREAKING for weak configurations.** A core refuses to boot when `auth.adminAccessKey` or
  `auth.filesReadTokenSecret` is a placeholder (such as the `OVERRIDE ME` of `production-config.yml`), in
  every environment, or shorter than 16 characters when `NODE_ENV=production`. Set long random values of
  your own (e.g. `openssl rand -hex 32`). `bin/check-config.js` reports the same.

### Previews no longer decode SVG

- **Security (hardening).** Event previews are raster thumbnails, and SVG is decoded by `librsvg`, a
  large native parser that a user-supplied attachment would reach. The previews worker now blocks the
  SVG loaders: a `picture/attached` event whose attachment is an SVG file gets the same answer as any
  other format it cannot preview (`422`, `corrupted-data`) instead of a JPEG rendering; a preview of
  such a file cached by an earlier release is no longer served and ages out with the cache clean-up.
  Raster formats (JPEG, PNG, GIF, WebP, ...) are unchanged.

## 2.0.0-rc.39 - 2026-10-06

### Image previews: sharp 0.35.5

- **Security.** The image library behind event previews is updated to `sharp` 0.35.5, which bundles
  `librsvg` 2.63.2 and fixes CVE-2026-96889 (GHSA-wq5f-xc86-pv6w): a memory flaw in decoding SVG
  that can lead to code execution on glibc-based Linux. The previews worker detects an attachment's
  format from its content, so an SVG file attached to a `picture/attached` event was decoded when its
  preview was requested; any account able to create such an event could reach it. Other formats were
  not concerned. Every published Docker image before this release (Debian-based, glibc) is affected.
  No API or configuration change; update promptly.

### A server-written event field no longer overwrites a concurrent client update

- **Fix.** The fields the server writes onto an existing event (a CMC trigger's `status` and
  `failure`, the `withdrawal` on a consent record, an invite's state, the outcome recorded on a
  scope update, the enrichment of a revoke arrival, a delegation record, an email record's status,
  a series event's `duration`, an attachment added or removed) are now applied onto the event as
  stored at write time. Before, such a write was built from the copy the server had read earlier,
  so an `events.update` landing in between was overwritten with that copy. The client's own change
  survives; the server-owned field is set alongside it.

### Event types 1.1.3: `consent/accept-cmc` declares `content.features`

- The published catalogue now declares `content.features` (`chat` / `systemMessaging`, booleans or
  null) on `consent/accept-cmc`, the field the platform reads and validates; `content.extra`, which the
  platform ignores, is marked deprecated. The test fixture and the runtime seed are re-vendored. No
  behaviour change: the platform already validated the same shape.

### CMC: an accept is only taken through the capability

- **Security.** A `consent/accept-cmc` written to `:_cmc:inbox` with a relationship token (the
  back-channel a peer holds on the requester's account) is now refused with `400 invalid-operation`,
  `error.data.id: 'cmc-event-type-not-allowed'`. Before, a peer could post one naming any
  `:_cmc:apps:*` scope of the requester's account, and the `chats` / `collectors` streams for that peer
  plus a back-channel with contribute rights on them were provisioned under it: a relationship the
  account never offered. An accept reaches the requester only through the capability's responses
  stream, which is how every released version has delivered it, so no client or peer core changes. The
  server-written copy of each accept on `:_cmc:inbox` is unchanged, as are `consent/request-cmc`,
  `consent/revoke-cmc` and `consent/back-channel-cmc` deliveries. The same applies to
  `consent/refuse-cmc`, also delivered only through the responses stream: a peer can no longer mark one
  of the requester's invites refused.

### Previews cache clean-up requires the admin key

- **Security.** `POST /clean-up-cache` and `POST /{username}/clean-up-cache` on the previews worker
  ran the cache clean-up for any caller. They now require `Authorization: <auth.adminAccessKey>` and
  answer "unknown resource" otherwise. The worker's port is internal and the public port never
  routed them, so only a caller already inside the host or its network was concerned. The nightly
  clean-up is unchanged.

## 2.0.0-rc.38 - 2026-10-06

### CMC: `features.chat` decides whether a relationship gets a chat channel (#149)

- **Features resolved by the server.** A relationship's `features` (`chat`, `systemMessaging`) are
  now resolved from the offer's `content.request.features` (each one true unless set to `false`);
  the accept's `content.features` may only narrow them, and a `true` there against an offer that
  turned the feature off is ignored (no error). Each side resolves against its own copy of the
  offer (an accept that does not arrive through the capability can only narrow a relationship the
  requester already holds) and stamps the resolved pair on the `consent/accept-cmc` trigger (at completion), on both
  relationship accesses (`clientData.cmc.features`) and on the requester's inbox mirror; an
  `events.update` of the accept keeps the stored `features`. Before,
  the value came from the accept as written: an accept without `features` recorded `null`, and an
  accepter could turn chat on against the offer.
- **No chat channel without chat.** A relationship whose resolved `features.chat` is false gets no
  `<scope>:chats:<peer>` stream and no chat permission, on either side (the `<scope>:chats` parent is
  still created, so a subscription or a query on it stays valid). The back-channel's
  `counterparty.remoteChatStreamId` is null and the back-channel delivery leaves it out. The
  collectors stream is unchanged. An app writing a chat on such a relationship gets
  `unknown-referenced-resource`.
- **Inbound guard.** A counterparty writing `message/chat-cmc` directly with its relationship token
  (creating one, editing one, or updating another event's type to it) is refused with `403 forbidden`, `error.data.id: 'cmc-chat-disabled'`, when the relationship's
  `features.chat` is false; likewise `notification/alert-cmc` / `notification/ack-cmc` with
  `systemMessaging: false` (`cmc-system-messaging-disabled`). Scope requests and scope updates are
  never gated. Relationships recording no features stay permissive.
- **Relationships accepted earlier** keep their chat stream and chat permission; the inbound guard
  refuses chat writes on them when `features.chat` is false. To decide whether to offer chat, read
  `features` (on the accept event, or from `listAcceptedRelationships`), not the stream's
  existence.
- `consent/accept-cmc` `content.features` is now validated: an object with boolean `chat` /
  `systemMessaging` when present (`400`, `error.data.id: 'cmc-invalid-event-content'` otherwise).
- `@pryv/cmc` needs no update: `acceptInvite` already narrows to the offer.

### CMC: an account cannot accept its own invite (#150)

- A `consent/accept-cmc` whose offer was made by the accepting account itself (an open link opened
  while signed in as the requester) now fails with `failure.reason: 'cmc-self-accept-forbidden'`,
  before any stream or access is created. Before, the account got a relationship with itself.
- Such a self-relationship, created before this change, is a single relationship access. Deleting
  it with `accesses.delete` now records `content.withdrawal` on the accept event that created it,
  and attempts no delivery to a peer.

### Server-written event fields survive a concurrent update

- **Fix.** A field the server writes on an event (a CMC dispatch status, the consent withdrawal
  record on a `consent/accept-cmc` event, the owner's confirmation) could be lost when a client
  updated or trashed the same event at that moment: the client's write was built from the copy it
  had read just before. `events.update`, `events.delete` (trash) and `events.deleteAttachment` now
  apply the client's change onto the event as stored at write time: the fields the request changes
  win, and a field sent back with the value the request read does not overwrite a newer stored
  value. `clientData` keys merge onto the stored map as before. Nothing changes in requests or
  responses.
- **Fix (CMC).** `content.status` and `content.failure` on every CMC event type are written by the
  server only: an `events.update` keeps the stored values and ignores client-sent ones, as it
  already did for the accept event's `approvedBy`, `ownerConfirmedAt` and `withdrawal`.

## 2.0.0-rc.37 - 2026-10-06

### Trusted proxies: proxy-addr 2.0.8 (CVE-2026-90711)

- **Security.** `proxy-addr`, which resolves the client address against `http.trustedProxies`, is
  now 2.0.8. Before it, an IPv4-mapped IPv6 entry with a short prefix (for example
  `::ffff:10.0.0.0/8` instead of `::ffff:10.0.0.0/104`) matched every IPv4 client, so any client
  could choose the address recorded for it (GHSA-jqcg-44mw-7w3h). Lists in plain IPv4 notation, the
  names `loopback` / `linklocal` / `uniquelocal`, and the default `['loopback']` were not affected.
- **Boot check.** A `http.trustedProxies` list that would trust every client (for example `::/1`
  or `::ffff:0.0.0.0/96`), or a subnet that matches no client (the short mapped prefix above: on
  2.0.8 it matches nobody, so the proxy would be recorded instead of the client), now refuses the boot
  with a message naming the entry. The same check runs when a worker process applies the list.

### Data stores: removing a key-value entry on SQLite

- **Fix.** On the SQLite storage engine, a data store's per-account key-value storage refused to
  remove an entry (`set(key, null)` failed with a SQL syntax error). PostgreSQL was not affected.

## 2.0.0-rc.36 - 2026-10-05

### Consent withdrawal recorded on the person's own record (#146)

- When a cross-account consent ends, the `consent/accept-cmc` event in the person's
  `:_cmc:apps:<app>` scope now carries `content.withdrawal = { at, by, accessId, revokeEventId? }`
  (`at` in seconds), whatever ended it: `accesses.delete` on the data grant
  (`by: 'accesses.delete'`), a `consent/revoke-cmc` written by the person (`'revoke-cmc'`,
  `revokeEventId` is that trigger), a revocation by the requester (`'peer-revoke'`,
  `revokeEventId` is the inbox arrival). A delegation detach keeps its existing
  `'delegation-detach'` marker. The field is server-owned (it cannot be written, changed or erased
  through the API) and never overwritten once set; after `accesses.delete` it lands shortly after
  the delete answers, and the user's socket clients receive `eventsChanged` when it does. Apps listing a person's consents should treat an accept event with
  `withdrawal` as ended (`@pryv/cmc` 3.18.0 does by default).

### A consent revocation that did not take effect no longer reads completed

- **Fix.** When a `consent/revoke-cmc` could not delete the relationship access on the writer's
  own account (a storage error), the trigger was still stamped `status: 'completed'` while the
  access kept working. It is now stamped `failed` with `failure.reason: 'cmc-revoke-delete-failed'`
  (`failure.detail.accessIds` names the accesses still in place) and retried like other transient
  failures, without delivering the revocation again to a peer the first attempt reached;
  nothing is recorded as revoked or withdrawn until the delete succeeds. An access found
  already gone (deleted meanwhile by another path) still completes.

### `cmcInvites[].accessName` (#147)

- An invite of an authorisation request (`POST /reg/access`) may name the data grant the person
  mints by accepting it: `accessName`, 1 to 256 characters, stored as sent and echoed with the
  invite on the 201 and on the NEED_SIGNIN poll (absent when not sent). The core never uses it;
  the authentication page passes it to the accept. An older core refuses an entry carrying it with
  `400 invalid-parameters`.

### `actAsManagedOnly` (#148)

- An authorisation request (`POST /reg/access`) may require the access to be granted for an
  account the user manages: `actAsManagedOnly: true`, with `actAs: 'allow'` or a username; refused
  with `400 invalid-parameters` with `actAs: 'deny'`, without `actAs`, or when not a boolean.
  Stored and echoed on the 201 and on the NEED_SIGNIN poll only when sent and `true` (`false` is
  treated as not sent); the outcome post cannot add or clear it. The core does not enforce it, the
  authentication page does. An older core drops the field (no echo); an older page behaves per
  `actAs`.

### No `REDIRECTED` outcome for an authorisation request

- **BREAKING (security hardening).** `POST /reg/access/{key}` no longer accepts
  `status: 'REDIRECTED'` (answered `400 invalid-parameters`, like any other unknown status), a
  `redirectUrl` is no longer stored from any outcome post, and the poll never answers
  `REDIRECTED`. The status let anyone holding a request key store an unvalidated URL served to the
  authentication page under a field pages are written to follow. No shipped authentication page
  ever sent it: a request stays on the core that created it (its poll URL is that core's own) and
  a credential for an account on another core travels by the shared-secret hand-off.

### Client addresses only from trusted proxies (`http.trustedProxies`)

- **Security.** The client address recorded in the audit log (`source.ip`, on API calls,
  socket.io calls and high-frequency series) was taken from the `X-Forwarded-For` header as
  sent, so on a core exposed directly (built-in TLS) any client could choose the address
  recorded for it. It is now resolved with a trusted-proxy list, `http.trustedProxies` (IPs,
  CIDRs, or `loopback` / `linklocal` / `uniquelocal`; default `['loopback']`): the header is read
  only when the request comes from a listed proxy, from the right, and the first untrusted
  address is the client. The core's own HFS dispatcher now hands the resolved address to the HFS
  worker instead of the client's header.
- **Security (DPoP).** `X-Forwarded-Host` / `X-Forwarded-Proto`, used to rebuild the URI a DPoP
  proof must name, are read under the same rule. A client reaching the core directly can no
  longer make a proof minted for another host pass.
- **BREAKING for proxies that are not on the same host.** A proxy on another host, or one
  reaching the core over a Docker bridge (Dokku's nginx arrives from `172.17.0.1`), must be added
  to `http.trustedProxies`, or every request is recorded with the proxy's address and DPoP
  proofs naming the public host are refused. nginx on the same host and a directly exposed core
  need nothing. The list in use is in the boot log; an entry that is not an IP, a CIDR or a known
  name refuses the boot. See INSTALL.md, "Client addresses behind a proxy".
- **Fix (previews worker).** The username-in-host rewrite is decided like the API server and the
  HFS worker.

### Image previews reachable again on the public port

- **Fix.** Image previews were unreachable for clients: the previews worker listens only on its
  internal port, and nothing on the public port routed to it (unlike high-frequency series), so a
  core terminating TLS itself answered 404 to every preview. The public port now routes the
  preview URL to the worker, in-process: `{apiEndpoint}previews/events/{id}` with optional
  `.jpg` / `.jpeg`, `w` / `h` and `auth` (i.e. `/{username}/previews/events/{id}` on a dnsLess
  core, `/previews/events/{id}` on `{username}.{domain}`). The nginx sample and INSTALL.md carry
  the matching location for deployments behind nginx. The worker's `clean-up-cache` maintenance
  call is not exposed.
- Usernames `users`, `oauth2`, `previews`, `series` and `system` are reserved: they are path
  segments the core routes itself, and on a dnsLess core such a user would lose part of its own
  API to them (existing accounts are not affected).
- **Security (logs).** Request logs no longer include access tokens passed as `?auth=` (preview
  and attachment links): the request trace of the API, HFS and previews servers, the error log's
  request location, and the in-process dispatchers write `auth=***`.
- **Fix.** `GET /reg/{username}/check_username` now answers `reserved: true` for a name that
  registration refuses (reserved words, `pryv…`, hosted-site and route-segment names), not only
  for a name already taken.

## 2.0.0-rc.35 - 2026-10-05

### High-frequency series on dnsLess cores with a username-looking host name

- **Fix.** On a dnsLess core whose public host name starts with a label that looks like a
  username (5 characters or more, e.g. `api-core1.example.com`), every high-frequency series
  request through the API port (`/{username}/events/{id}/series`, `/{username}/series/batch`)
  answered `404 unknown-resource`. The HFS worker now decides whether the host carries a
  username exactly as the API server does. Other API calls were not affected.

### Account deletion on the SQLite series engine leaves no directory

- **Fix (privacy).** Deleting an account removed its high-frequency series file but left an empty
  directory named after the account's username under the users directory. The directory is now
  removed too. Directories left by earlier deletions are empty and can be removed by hand; they
  are named `user.<username>`, a few levels under `var-pryv/users/`:
  `find var-pryv/users -type d -name 'user.*' -empty -delete`.

### Clock-skew checks at core join and at TLS certificate load

- **Joining a cluster.** `bin/master.js --bootstrap` now compares the new core's clock with the
  issuing core's (its API root `meta.serverTime`, else the HTTP `Date` header) before sending the
  ack, and refuses the join when they differ by more than 30 s: the master exits 1, the join token
  is not used and the bundle file is kept, so fixing the clock and re-running the same command
  succeeds. New flag `--bootstrap-clock-skew-seconds <n>` (default 30, `0` disables). When the
  answer carries no server time the check is skipped with a log line.
- **Loading a TLS certificate.** New config key `cluster.clockSkewSeconds` (default 30, `0`
  disables). A certificate from the Let's Encrypt engine whose validity window does not contain
  the local clock (with that tolerance on `notBefore`) is not written to disk, mirrored to
  `http.ssl.*` nor hot-swapped into the workers; the core logs `refusing to materialize ...`,
  keeps the previous certificate and retries every minute. A worker asked to reload such a
  certificate keeps its current one. A custom certificate outside its window at boot is reported
  with a warning (never refused, so the worker does not crash-loop).
- **Scope.** These are checks at join and at certificate load. Clock synchronization itself
  (chronyd / ntpd) stays the host's job; there is no periodic clock polling.

## 2.0.0-rc.34 - 2026-10-02

### Attachments with an active content type are served in a sandbox

- **Security.** An attachment keeps the content type declared at upload. When that type is one a
  browser executes or renders as a document (`text/html`, `application/xhtml+xml`,
  `image/svg+xml`, `text/xml`, `application/xml`, `text/xsl`, any `*+xml`,
  `multipart/x-mixed-replace`, and the JavaScript types (`text/javascript`, `application/javascript`
  and their legacy variants); parameters and case ignored),
  `GET /{username}/events/{id}/{fileId}[/{fileName}]` (with an
  `Authorization` header or a `readToken`) now also sends
  `Content-Security-Policy: sandbox; default-src 'none'`, next to the
  `Content-Disposition: attachment` every attachment already carries. Opened on the API origin,
  such a file can no longer run scripts, load resources or reach the API with the viewer's
  session. Uploads are not refused for their type, and other types (PNG, JPEG, PDF, JSON,
  plain text, octet-stream, ...) are served as before.
- **Apps:** a browser that renders such an attachment anyway (a frame or tab pointed at the
  attachment URL, a client ignoring `Content-Disposition`) gets a sandboxed document: no script,
  no style, no image loads. To display HTML or SVG attachments, fetch the content and render it
  in the app's own sandbox. `<img src>` of an SVG attachment is not affected (an image does not
  run scripts).

### Hosted sites: HSTS behind a TLS-terminating proxy (`hostedSites.<name>.hsts`)

Hosted-site answers carried `Strict-Transport-Security` only when the request reached the core
over TLS. Behind a proxy that terminates TLS (nginx, a load balancer, Dokku) the core sees plain
HTTP, so the header was never sent although users reach the site over HTTPS.

New optional per-site key `hostedSites.<name>.hsts`, set from the configuration only (no request
header such as `X-Forwarded-Proto` is trusted):

- `auto` (default, unchanged behaviour): HSTS only when this core terminates TLS.
- `always`: HSTS on every answer. Set it when a proxy in front terminates TLS and the site is
  HTTPS-only (browsers only honour the header received over HTTPS). In dnsLess mode the site
  shares the API's host, so this applies to that whole host.
- `never`: no HSTS, even over TLS.

A `strict-transport-security` set in the site's `headers` still replaces the built-in value.

```yaml
hostedSites:
  account:
    static: /srv/pryv/sites/account
    hsts: always
```

The header value is unchanged (`max-age=31536000`, this host only). Any other value refuses the
boot.

### Platform DB: rqlite 10.5.1 (was 9.4.5)

- The image and `storages/engines/rqlite/scripts/setup` bundle rqlite 10.5.1. Under 9.x a node
  killed while taking a snapshot could later restore stale pages into its copy of the platform DB
  (keyValue index missing rows, a key stored twice); 10.x keeps that state crash-safe, checksums
  its snapshot files and stops a node on a node-local SQLite error. No change to the flags or the
  HTTP API the core uses.
- **Fix (multi-core).** After the leader core restarted, the first platform write a follower core
  forwarded to it failed once with `read protobuf length: EOF` (rqlite 9 reused a stale connection
  to the restarted leader without retrying). rqlite 10 retries on a new connection, so the write
  succeeds.
- **One-way data directory upgrade.** The first start converts the rqlite data directory and
  rebuilds the node's database from its snapshot store; rqlite 9 cannot open it afterwards, so
  rolling the image back to an older release needs the data directory restored from a backup.
  Upgrade from 2.0.0-rc.33 or later (older masters could interrupt rqlited's snapshot on stop),
  back up and check the snapshot store before the first start, and upgrade every node of a
  cluster back to back (followers first): see INSTALL.md, "Upgrading the bundled rqlite (9.x to
  10.x)".
- Keep rqlite's HTTP port (4001) closed to the outside: rqlite 10 also serves an unauthenticated
  web console there.
- Native installs: `scripts/setup` keeps an existing `bin-ext/rqlited` and warns when its
  version differs from the pinned one; replace it by hand as described there.

### Backups carry high-frequency series data

- **Fix (data loss in backups).** `bin/backup.js` backups contained no high-frequency series
  data, on every series engine, and nothing warned: backup and restore addressed each user's
  series under a different key than the one the series are stored under. Backups taken before
  this release carry no series: **take a new backup after upgrading**.
- **Fix (InfluxDB).** Series backed up from the InfluxDB series engine could not be restored
  (point times were written in a format its import refused). Series now move between any two
  series engines.
- The backup manifest's `coreVersion` now reports the core's release (it read `1.9.3`).

## 2.0.0-rc.33 - 2026-10-02

### Platform DB: the master waits for rqlited at shutdown; periodic integrity check

- **Fix (data integrity).** At shutdown the master could exit before its embedded rqlited had
  finished the snapshot it writes on close, and rqlited's output went to pipes the master read, so
  the master's exit killed it mid-snapshot. With rqlite 9.x an interrupted snapshot can be restored
  at the next boot and corrupt the node's copy of the platform DB (keyValue index missing rows, a
  key stored twice). The master now stops the workers, then rqlited, and exits only once rqlited
  has exited. rqlited writes to the master's own stdout/stderr (or to
  `storages.engines.rqlite.logFile` when set), so its output no longer depends on the master.
- **Give the master at least 30 s to stop** (systemd `TimeoutStopSec`, Docker `docker stop -t 30`
  / compose `stop_grace_period: 30s`; Dokku's default is 30 s). The sequence is bounded at 28 s.
- **Upgrading from rc.32 or older:** the running (old) master still has the bug when it is stopped
  for the upgrade. Stop rqlited first (`kill -TERM` on the rqlited child, wait for
  `rqlited exited (code=0` in the master's log), then restart. After any restart, check each node
  with a `level=none` read (INSTALL.md, "Platform DB integrity").
- **Periodic check.** The master re-runs the platform DB integrity check every
  `storages.platform.integrityCheckIntervalMs` (default 1 h, `0` disables) and logs an ERROR at
  every failed check, INFO when it passes again. Repair: INSTALL.md, "Platform DB integrity".

### `bin/integrity-check.js`: `--config <file>`, readable failure without rqlited

- The tool now accepts `--config <file>` and layers that file on top of the default config, as the
  core does. A core started with a host-config file (a multi-core joiner, for instance) can now be
  checked with its own PG host, storage paths and rqlite URL:
  `node bin/integrity-check.js --platform --config <file>`. It used to refuse the argument
  (`Unknown argument: --config`).
- When the platform DB cannot be reached (e.g. in a one-off container where no rqlited runs), the
  tool exits `1` with `Platform DB unreachable at <url>: is rqlited running for this core?`
  instead of a bare `Error: fetch failed`.
- `--help` prints the tool's own usage again (it printed a generic options list); `-h` was not
  affected.
- `bin/integrity-check.js`, `bin/cmc-scrub-credentials.js` and `bin/reconcile-user-cores.js` now
  exit `1` with `--config: file not found` when the `--config` file is missing or not given. They
  used to ignore it silently and run against the default config, i.e. possibly another storage
  than the core's.

### `config/production-config.yml`: reset, verification and SSO landing pages on the account app

`auth.passwordResetPageURL` and `auth.emailVerificationPageURL` pointed at the old app-web-auth3
pages (`https://sw.pryv.me/access/reset-password.html`, `.../verify-email.html`), which answer 404:
password-reset and email-verification emails sent users to a dead page. They now default to
`https://account.pryv.me/reset-password` and `https://account.pryv.me/verify-email` (the commented
`sso.landingPageURL` example to `/sso-signin`), pages of app-web-user-account that read the same
link parameters. A platform that sets these keys in its own config is unaffected; one that relied
on the shipped values should set them to its own account app.

The password-reset link also keeps a query the page URL already carries (e.g.
`?pryvServiceInfoUrl=…` for an account app serving several platforms): the token is appended with
`&` there, as the email-verification link already did, instead of a second `?` that folded it into
the operator's parameter. The `bin/init.js` config appendix's SSO example now points at the account
app URL given to the wizard.

## 2.0.0-rc.32 - 2026-10-01

### Consent invites inside the authorisation request (`cmcInvites`)

An app can ask the user, in the same authorisation request (`POST /reg/access`), to also answer
cross-account messaging invites it received: `cmcInvites: [{ capabilityUrl, mandatory?, for? }]`,
1 to 8 entries, each `capabilityUrl` an absolute http(s) URL of at most 2048 characters,
`mandatory` a boolean (default `false`), `for` `'self'` (default) or `'target'` (an account the
user manages through account delegation, when the access is granted for it). A malformed list is refused
`400 invalid-parameters`. The request's size ceiling (`access:maxRequestBytes`) still applies.

- **Detection:** the 201 answer echoes the normalised `cmcInvites` (with `mandatory` and `for`
  filled in) only when the core understood them; an older core drops the field. The NEED_SIGNIN
  poll carries the same list for the auth page.
- **Outcomes:** the auth page posts, with `status: 'ACCEPTED'`, one outcome per invite in the
  request's order: `{ acceptEventId, dataGrantAccessId?, acceptedFor?: 'self' }`,
  `{ declined: true }` or `{ reason }`. A list of the wrong length or shape, or one sent with
  another status or on a request without invites, is refused `400` before anything is written.
  The ACCEPTED bodies (POST answer and polls, inline or hand-off) carry it as `cmcInvites`.
- **A hint, not a proof:** the outcomes are what the page reports; the requester learns the truth
  from its own inbox (`consent/accept-cmc`). `mandatory` is enforced by the auth page: a declined
  mandatory invite ends the request `REFUSED` with `reasonId: 'REFUSED_MANDATORY_CONSENT'`, and a
  mandatory invite that could not be accepted with `reasonId: 'MANDATORY_CONSENT_FAILED'` (its
  `message` names the invite and the platform's error id). The core stores both as given.
- The capability URLs stay in the request, which lives in this core's memory only (at most one
  hour, and 120 s after its outcome is first read) and is readable by whoever holds the poll key,
  as the rest of the request is.

## 2.0.0-rc.31 - 2026-10-01

### Platform DB integrity: checked at every boot and by `bin/integrity-check.js`

A corrupted primary-key index on the platform DB raises no error by itself: upserts then store a
key twice and lookups miss rows (user-to-core mappings, unique-field reservations, DNS records).
Each core now checks its own copy, read-only: once at boot (an `ERROR` naming the duplicated keys,
the boot continues) and on demand with `node bin/integrity-check.js --platform` (exit code `1` on
failure, `--json` for the report). A run of `bin/integrity-check.js` without `--user` also checks
the platform DB after the users; its `--json` output is unchanged (a platform failure is reported
on stderr and in the exit code). With rqlite the check runs `PRAGMA integrity_check` and a
duplicate-key scan that bypasses the index; with PostgreSQL the duplicate-key scan only. INSTALL.md
§ "Platform DB integrity" gives the repair (a table rebuild).

### Hosted sites: a proxy upstream's Content-Security-Policy and Permissions-Policy are kept

A proxied hosted site used to lose its upstream's `Content-Security-Policy` and
`Permissions-Policy` (the response allow-list did not include them), so it ran with only the
anti-framing policy. The upstream CSP is now sent as a further policy after the site's own
(anti-framing, then the operator's `headers` CSP if any): browsers enforce every policy, so it
can tighten but never relax framing. The upstream `Permissions-Policy` is kept unless the
site's `headers` set one. Static sites are unchanged.

### Embedded DNS: `dns.ip6: '::'` next to `dns.ip: 0.0.0.0` now binds on Linux

The IPv6 UDP socket of the embedded DNS server was dual-stack, so with `dns.ip6: '::'` and
`dns.ip: 0.0.0.0` on the same port the boot failed on Linux with `EADDRINUSE`. It is now
IPv6-only, like the IPv6 TCP listener already was.

### Removing a delegate: the account owner reviews the consents the delegate gave

`delegations.detachDelegate` takes an optional `keepAccessIds`: the consent grants (cross-account
messaging data grants) the delegate gave for the account that the account owner keeps. Over HTTP,
`DELETE /delegations/delegates/<username>?keepAccessIds=<id>&keepAccessIds=<id>`; in a batch call,
an array param. Nothing is kept by default.

- **Every id must be a consent grant given through the relationship being removed** (an access of
  the account carrying `clientData.cmc.role === 'counterparty'` and the delegation lineage of this
  relationship). Otherwise the whole call is refused before anything is written: `400`,
  `delegation-invalid-keep-list` (`error.data.accessId` names the first id refused). A keep list
  that is not an array of ids is refused the same way.
- **A kept grant** loses its delegation lineage (`clientData.delegation` is removed): it is then
  the account owner's own consent, `access-info` with its token no longer reports a delegation,
  and the requester is told nothing. Its accept event (`consent/accept-cmc`) records
  `content.ownerConfirmedAt` (the detach time, seconds); `approvedBy` stays as history.
- **A grant not kept** is deleted and its requester receives `consent/revoke-cmc`, as before. Its
  accept event now records `content.withdrawal = { at, by: 'delegation-detach', relId }`, so every
  consent a delegate gave carries its end on the managed account.
- **`ownerConfirmedAt` and `withdrawal` are server-owned like `approvedBy`**: a client-supplied
  value is dropped on create, by any token, and an update keeps the stored value.

The other accesses granted through the delegation are deleted as before, whatever the keep list.

### Fixed: high-frequency series answer 400 to a malformed JSON body

A request to the high-frequency series endpoints whose JSON body cannot be parsed (or is too large)
is now answered `400` with `invalid-request-structure`, like every other API answer, instead of a
`500` whose error id was the parser's message.

## 2.0.0-rc.30 - 2026-10-01

### Security: `X-Content-Type-Options: nosniff` on every API answer; the OAuth2 error page refuses framing

Every answer of the API (high-frequency series, previews and the Socket.IO HTTP transport
included) now carries `X-Content-Type-Options: nosniff`, errors and `OPTIONS` included, so a
browser never second-guesses the declared content type. Attachments are served with the content
type the client declared when uploading them: with `nosniff` a browser no longer guesses a type
instead (an attachment uploaded as `text/plain` is not rendered as an image cross-origin), so
clients should declare the right type at upload. The HTML error page of
`GET /oauth2/authorize` (missing `client_id` or `redirect_uri`, unknown client, unregistered `redirect_uri`) also carries
`Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `X-Frame-Options: DENY`
and `Referrer-Policy: no-referrer`: a page of the authorization server is never framed, loads
nothing and never leaks its URL as a referrer.

Hosted sites, dnsLess topology: the `/<name>` → `/<name>/` redirect now carries the same headers
as every other answer of the site (`nosniff`, `Referrer-Policy`, HSTS over TLS and the
operator's `headers`), not only the anti-framing ones.

### A delegate may accept a consent for the account it manages

A carer who manages an account through account delegation (a parent for a child) can now give
the consent a cross-account messaging request asks for, with the delegate token: writing
`consent/accept-cmc` with the delegate token is no longer refused (an app or shared access the
delegate granted stays refused by the personal-token rule, as for any app).
Publishing an offer (`consent/request-cmc`) and widening a grant (`consent/scope-update-cmc`)
stay reserved to the account owner (`400`, `delegation-grant-requires-owner`), as does the
OAuth2 consent.

- **The data grant carries the delegation lineage.** The grant minted for such an accept carries
  `clientData.delegation = { kind: 'delegated-child', relId, delegate, viaAccessId }`, taken from
  the authenticated access (never from the request), like an access the delegate creates with
  `accesses.create`. `access-info` with the grant's token reports
  `delegation: { isDelegatedAccess: true, controlledUsername, delegate, grantedVia: 'app' }`, so
  the requester can tell a consent was given by a delegate.
- **The accept event records who approved.** It carries
  `content.approvedBy = { delegate: { username, hostSlug }, relId }` (`hostSlug` when known),
  stamped by the server when the event is written. A client-supplied `approvedBy` is dropped on
  create, by any token, and an update keeps the stored value. An accept the account owner writes
  has no `approvedBy`.
- **An accept in progress when the delegation ends does not complete.** The relationship is
  checked when the accept is processed and again once the grant exists: if the delegation was
  detached in between, no grant is left and the accept fails with
  `cmc-handler-delegation-ended` (not retried).
- **Detach withdraws those consents and tells the requester.** `delegations.detachDelegate`
  deletes the consent grants given through the relationship together with the other accesses
  granted through it (synchronously, before it answers), and each requester then receives
  `consent/revoke-cmc` in its inbox, as for a consent withdrawn with `accesses.delete`, instead
  of meeting a dead token. Delivery is best-effort and never holds the detach. The requester may
  invite again and the account owner may accept.

## 2.0.0-rc.29 - 2026-09-30

Security update of runtime dependencies (8 high and 3 moderate advisories cleared, including
nodemailer SMTP credential disclosure across transports); the install wizard, the
`bin/check-config.js` hint and the cmc implementers' guide point at the reference account app
on its own origin, `https://account.pryv.me` (see `CHANGELOG-v2-back.md`).

### Security: hosted sites refuse to be framed (clickjacking)

Hosted-site answers carried no framing policy, so any page could frame a hosted site (e.g. an
account app's consent page) and trick a click. Every hosted-site answer, whatever its status
(including 404, 405, 5xx and the redirects), now carries
`Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`.

New optional per-site key `hostedSites.<name>.frameAncestors`, a non-empty list of CSP source
expressions allowed to frame the site:

```yaml
hostedSites:
  account:
    static: /srv/pryv/sites/account
    frameAncestors: ["'self'", "https://app.example.com"]
```

The answers then carry `frame-ancestors 'self' https://app.example.com`; `X-Frame-Options` is
`SAMEORIGIN` for `["'self'"]` alone and omitted for any other list (it cannot express one).
Entries with spaces, `;` or `,`, an empty list, an unquoted `self` / `none`, or `'none'` next to
other entries (browsers would ignore it and allow the others) refuse the boot; keywords are
case-insensitive.

- **BREAKING (hosted sites that are framed on purpose).** A site framed by another page (an
  embedded dashboard, say) is refused by browsers after the upgrade until its entry lists the
  framing pages in `frameAncestors`.
- **BREAKING (config).** `x-frame-options` in a site's `headers` refuses the boot: framing is set
  with `frameAncestors`, since browsers follow the CSP `frame-ancestors` it sends. A
  `content-security-policy` in the site's `headers` is now sent as a second policy next to the
  anti-framing one (browsers enforce both); it can no longer be used to allow framing.

## 2.0.0-rc.28 — 2026-09-29

### Hosted sites: serve a static folder or proxy a fixed upstream under a reserved name

New config key `hostedSites` (default `{}`: nothing changes). Each entry turns a platform
name into a web site instead of a user account:

```yaml
hostedSites:
  account:
    static: /srv/pryv/sites/account         # a folder holding index.html
  docs:
    proxy: https://example.github.io/docs/  # a fixed upstream
    headers: { content-security-policy: "default-src 'self'" }
```

- **Where it answers.** DNS topology (`dns.domain` set, dnsLess off): on
  `<name>.<dns.domain>`, its own origin. dnsLess: under `<dnsLess.publicUrl>/<name>/`
  (`/<name>` redirects there), which is the **same origin as the API**, not a separate one;
  bundles must be built for that base. Without `dns.domain` and without dnsLess the boot is
  refused.
- **Static**: GitHub Pages-like (`index.html`, `.html` fallback, `404.html` with status 404,
  ETag / 304, Range, HEAD); dotfiles and anything outside the folder answer 404.
- **Proxy**: GET and HEAD only, request and response headers by allow-list (no cookies,
  `Authorization` or client address upstream; no `set-cookie` back), redirects inside the
  upstream rewritten to the site, 502 / 504 on upstream failure or silence. An `http://`
  upstream warns at boot; an upstream on the platform's own domain is refused.
- Every site answer carries `nosniff`, a referrer policy, HSTS (this host only) over TLS and
  the entry's `headers`; never the API's CORS or `api-version` headers.
- **Reserved usernames.** A site name is refused at registration (`409 item-already-exists`)
  and by the change-username method (`400 invalid-operation`) on every core, including a
  name that only another core serves.
- **Boot refusals (new).** A core does not start when a `static` folder is missing or has no
  `index.html`, when an existing user holds a site name (rename the user or pick another
  name), when a site name is the id of any core of the platform, or when a name clashes
  with `reg`, `access`, `mfa`, `lsc` or a `dns.staticEntries` key. `bin/check-config.js`
  reports the shape problems. In dnsLess, API root segments (`reg`, `system`, `www`,
  `auth`, `users`, `oauth2`, `service`, `apps`) are refused as site names.
- **Embedded DNS.** `<name>.<dns.domain>` answers the A / AAAA of the cores that serve the
  site, ahead of `dns.staticEntries` and usernames; a runtime DNS record with that name is
  shadowed (with a warning).
- Known limitation: `/socket.io/` on a site host is still answered by the API's Socket.IO.

## 2.0.0-rc.27 — 2026-09-28

### Embedded DNS: TCP/53 and RFC-conformant answers (operator action: open TCP/53)

When `dns.active: true`, the embedded DNS server now also listens on **TCP** on `dns.port`
/ `dns.ip` (and `dns.ip6` when set), as RFC 7766 requires. **Allow TCP 53 inbound** next to
UDP 53 in the host firewall / cloud security group, and publish it in Docker
(`-p 53:53/udp -p 53:53/tcp`; the image now `EXPOSE`s `53/tcp`). No new config key.

- Negative answers (NXDOMAIN, and NOERROR with no data such as `CAA` on a name without CAA
  records) now carry the apex SOA from `dns.records.root.soa` in the AUTHORITY section,
  with the negative TTL `min(dns.defaultTTL, soa.minimum)` (RFC 2308). Resolvers such as
  Unbound 1.18+ (used by Let's Encrypt and Quad9) discarded the previous SOA-less answers,
  which made Let's Encrypt's CAA check fail (SERVFAIL) for every name of the domain.
- Answers set the AA (authoritative) flag and no longer echo the query's AD/CD bits.
- Queries for names outside `dns.domain` are answered **REFUSED** instead of NXDOMAIN
  (monitoring that expected NXDOMAIN from these servers sees a different rcode). A name
  that merely ends with the domain string (e.g. `notexample.com` for `example.com`) is now
  out of zone.
- A bind failure (port taken, missing `cap_net_bind_service`) now stops the boot with
  `DNS server failed to bind …` instead of hanging silently. A deployment where another
  process holds TCP 53 now fails at boot: free the port first.

### Profile: MFA state stays out of the profile methods (security)

The private profile's `mfa` (the MFA enrolment) and `mfaThrottle` (the failed-attempt
tally) are managed by the MFA methods only: `PUT /profile/private` refuses them with
`400 invalid-operation` (writing nothing). `GET /profile/private` shows the enrolment
without its secrets, `mfa: { method, content, totp: { confirmedAt, algorithm, digits,
periodSeconds } }` (`content` is the account holder's own data, e.g. the phone an SMS
method texts), and never shows `mfaThrottle`. Data exports built on that read (such as
the subject account backup) therefore keep the subject's MFA data but no longer carry the
encrypted TOTP secret, the replay step or the recovery-code hashes. The admin MFA reset (`DELETE /system/users/:username/mfa`) now always targets the
private profile; on SQLite it could previously hit another profile of the user and leave
the enrolment in place.
Separately, the app profile of `/profile/app` is keyed by the access name, so an app access
named `private` or `public` could read and write the user's private or public profile; such
names now have no app profile (`400 invalid-operation`).

### MFA: the per-account limit is a backoff, not a lockout (security)

Replaces the per-account lockout introduced in 2.0.0-rc.16 ("MFA: per-account
failed-attempt limit"). That lockout let anyone holding a user's password lock the
user's second factor for `lockoutSeconds`, renewable indefinitely. Failures still accrue
per account across logins, but past `services.mfa.attempts.backoff.freeFailures` (default
3) failures within `perAccountWindowSeconds`, each further failure only delays the NEXT
attempt: `baseSeconds` (default 2), doubling up to `maxSeconds` (default 300). The real
user therefore waits at most `maxSeconds` even while under attack, and a successful
second factor clears the tally. The `attempts` block is platform-wide policy: set the same
values on every core.

- During a delay, `mfa.verify`, `mfa.confirm` and `mfa.challenge` answer `429
  too-many-attempts` with a `Retry-After` header and `error.data.retryAfterSeconds` (for
  browsers that cannot read the header cross-origin); a code sent during the delay is
  neither checked nor counted.
- The failing guess itself is answered as before (`400`, or `401` when the per-session
  ceiling invalidates the session); only the following attempt is delayed.
- `services.mfa.attempts.perAccount` and `services.mfa.attempts.lockoutSeconds` are no
  longer read (a boot warning names them when present). `backoff.maxSeconds: 0` disables
  the per-account backoff. A tally stored by the former lockout is carried over and its
  lock is not honoured.
- `mfa.recover` stays exempt, and still clears the tally.

### MFA: a TOTP code is consumed atomically (security)

The replay guard now consumes the accepted time step with one conditional storage write
(the enrolment is unchanged and the stored step is still below the accepted one). Two
verifications of the same code arriving at the same time, on different sessions or
different API workers, release exactly one token; the other is answered like a wrong code.
A code for an earlier step inside the drift window is refused once a later step was used.

### MFA settings are checked at boot

`services.mfa` settings that cannot work now refuse the boot with a message naming the key,
instead of failing each request: an unknown `mode`; a `defaultMethod` that is not an active
method set explicitly; a `methods.totp.secretsKey` that is not the base64 of 32 bytes;
TOTP `digits` outside 6-8, `periodSeconds` outside 1-3600 or `driftSteps` outside 0-10;
an active SMS method with an unknown mode or without the endpoint urls its mode needs;
`sessions.ttlSeconds` below 1. Boot warnings, which never refuse the boot: removed or
invalid `attempts` values, backoff settings that silently weaken it (`baseSeconds: 0`, or
`maxSeconds` above `perAccountWindowSeconds`), an unset `defaultMethod` whose implicit
`totp` is inactive, and a legacy SMS-only `mode` in effect. `bin/check-config.js` runs the same
check on an override file (merged over the shipped defaults).

### New accounts get the CMC reserved streams at creation

The reserved `:_cmc:` stream tree (`:_cmc:`, `:_cmc:inbox`, `:_cmc:apps` and the
plugin-internal subtree) is now created together with the account, so a new account's
first `streams.get` (with a personal token, or an access whose permissions cover those
streams) already lists `:_cmc:`, `:_cmc:inbox` and `:_cmc:apps`. Until now the
tree appeared only on the first CMC read, write or access grant. Accounts created before
this change, or whose creation-time attempt failed (it never fails the registration), are
still provisioned on first touch as before. Clients that snapshot a fresh account's stream
list will see these three streams.

## 2.0.0-rc.26 — 2026-09-24

_(2.0.0-rc.25 carries the same changes but published no image: its build could not run the lib-js conformance suite, because backloop.dev stopped issuing certificates without a secret. Use rc.26.)_

### CMC accept and back-channel records no longer carry access tokens (security)

Accepting an invite writes a `consent/accept-cmc` event into the accepter's own
`:_cmc:apps:<app-code>` stream. That event stored two working credentials: the data-grant
endpoint under `acceptedBy.apiEndpoint`, which is a token to the accepter's own data, and
the invite URL under `capabilityUrl`. Both are now stored with the token removed, so what
remains names the endpoint and opens nothing. The refuse record is stripped the same way.

This mattered because an app can hold `read` on that stream, typically the requesting
app's own, and because an export of the account includes it: a "download my data" file
meant to be shareable handed a live credential to whoever received it.

The record keeps what it is read for. `dataGrantAccessId` still names which access was
granted and `content.from` still names the counterparty, which is what
`listAcceptedRelationships` reads. An app that treated `acceptedBy.apiEndpoint` as a
usable connection now receives a URL without a token and must use `dataGrantAccessId`
instead. A record left by a FAILED accept is stripped the same way, which matters because
a failed single-use accept leaves the invite unconsumed and therefore still live; the
retry queue is unaffected, since it re-dispatches from its own copy in a stream no API
read path reaches. Nothing else in the handshake changes: the endpoint delivered to the
requester, which is what makes the grant usable at all, is untouched.

The same applies to the **back-channel record**, in the other direction. After an accept,
the requester delivers a `consent/back-channel-cmc` event into the accepter's
`:_cmc:inbox` whose `apiEndpoint` is the requester's own back-channel endpoint. That is a
credential to the *requester's* account sitting in the *accepter's*, and `:_cmc:inbox` is
a stream apps poll by design and every export carries. Its token is now removed once the
delivery has been handled. Nothing depends on the event's copy: the handler writes the
endpoint to the data-grant access's `clientData` first, and that is what the chat, system
and revoke paths read.

`grantedAccess.apiEndpoint`, on the accept event delivered to the requester, is
deliberately NOT stripped: `cmc.waitForAccept()` returns it and apps open a connection
with it, which is the documented handshake.

**The token is now removed before the record is stored, not after.** Previously the row
was written exactly as sent and a later status update scrubbed it, so between the two the
stored record held a live credential, and the change notification that `events.create`
emits pointed subscribers at it in precisely that window. An `events.create` for
`consent/accept-cmc`, `consent/refuse-cmc` or `consent/back-channel-cmc` now strips the
credential before the event is persisted, so the store never holds it at all. The change
notification that `events.create` emits carries the event's content, not just a pointer to
it, so that payload no longer carries the token either. Two consequences for apps: the
`201` response echoes the record as stored, which means a token-less `capabilityUrl` (or
`apiEndpoint` on a back-channel record), and reading the event back at any moment, however
soon, shows the same. An app that relied on reading its own invite token back out of the
create response must keep the value it posted. `consent/request-cmc` is unaffected: its
`capabilityUrl` is the invite the app hands out.

A back-channel delivery failure also stopped writing the peer's endpoint to the
operator's log with its token attached.

A core running with `versioning.forceKeepHistory` also stopped archiving the trigger's
intermediate statuses. A version row snapshots the content as it was before an update, so
with history on, the stamp that removes the token would have preserved it in a row that
`events.getOne?includeHistory=true` still reaches. These stamps are the plugin's own
bookkeeping rather than user edits, so they no longer produce history rows at all; the
trigger's final state is unaffected.

Events written before this change keep the tokens already stored in them.
`bin/cmc-scrub-credentials.js` rewrites those older records in place: run it once per
core, `--dry-run` first. It covers settled records, completed and failed, including
trashed ones, and leaves a record that is still mid-flight alone, reporting it so a later
run can sweep it. A core that was running with `versioning.forceKeepHistory` may also hold a
credential in an older record's version history, which no supported write path can
rewrite; the tool names those records rather than appear to clean them. Revoking a
relationship invalidates the grant its token belongs to.

## 2.0.0-rc.24 — 2026-09-22

### Ceilings on the access requests a core holds at once (security)

`POST /reg/access` needs no credentials, and each request it creates is held in the core's
memory for up to an hour, so a flood of calls could grow that process until it died. Two
ceilings now bound it:

- `access.maxLiveRequests` (default 10000, `0` disables): how many pending requests one
  core holds. Over it the core answers `429 too-many-requests` with a `Retry-After` header;
  the message names neither the ceiling nor how close the caller got. The count and the
  write happen in one step, so concurrent calls cannot slip past it together.
- `access.maxRequestBytes` (default 16384, `0` disables): the stored size of a single
  request, which is what makes the first ceiling a real memory bound (the fields an app
  sends are stored as sent, under a body limit measured in megabytes). Over it the core
  answers `413 payload-too-large`. A request carrying permissions and a consent form is a
  few KB, so the default leaves a wide margin. The ceiling applies to **every** write of a
  request, including `POST /reg/access/{key}`, which rewrites the same entry and takes no
  credentials beyond the key; an over-large outcome post is refused and the stored request
  is left untouched. That post's text fields (`username`, `token`, `apiEndpoint`,
  `reasonId`, `message`, `redirectUrl`) must now be strings, else `400 invalid-parameters`.

Both counts are per core, like the requests themselves, and expired or decided requests
stop counting once their window passes. This is a last line of defence: configure a rate
limit for `/reg/access` in the reverse proxy in front of the core as well.

### Third-party sign-in keeps the app's return context

`GET /auth/sso/:provider/start` accepts an optional `ssoReturn` query parameter: an opaque
string of at most 2048 characters in the form-urlencoded alphabet that the auth app uses to
remember where the user came from (its own `returnURL`, `state`, `requestingAppId`, `next`).
The core stores it in the signed state cookie and, once that cookie has verified at the
callback, hands it back unchanged as `ssoReturn` on the landing page's URL fragment, on every
outcome (`login`, `mfa`, error). The core never interprets it and still redirects only to
`sso.landingPageURL`; a value that is too long or malformed is refused with `400`.

A start without `ssoReturn` behaves exactly as before, and a landing page that does not know
the key ignores it. Before this, an app that sent a user through third-party sign-in got no
completion redirect back: the query it started from was dropped at the first hop, so the user
landed on the account profile instead of wherever the app had sent them.

### An OAuth client can be registered under an opaque `client_id`

`client_id` was always the app account's username, and that id is a key in the
replicated platform store (the client record, its revocation tombstone, the DPoP keys
seen) as well as travelling in URLs and in the name of the access a grant mints. On a
deployment that keeps usernames out of the platform store, the username went in anyway.

`bin/oauth-client.js create <username>` now takes `--client-id <opaque-id>` (4 to 64
characters of `A-Z a-z 0-9 . ~ -`; `_` is excluded because the store scans keys with SQL
`LIKE`, where it is a wildcard). An id already registered, or one that is an account name
on the platform, is refused. The record still points at the account, by user id, and
`client_name` then defaults to the id rather than the username.

Two things still name the account unless the operator acts: `client_name` (pass `--name`)
and the capability URL of a `cmc:` offer, which is built from the publishing account's
API endpoint and is needed by every authorization-code client.

Nothing changes for existing clients: without the flag the `client_id` is the username as
before, and `create` now says so on stdout. `client_id` cannot be changed on an existing
record (`update` refuses the flag), so moving an app to an opaque id means revoking and
re-creating it: live tokens and refresh chains die and users re-run the authorization
flow, while their consent records survive (keyed by the offer, not by the client).

## 2.0.0-rc.23 — 2026-09-18

### Managed shared accesses no longer outlive their managing app access (security)

The expiry chain (a `shared` access managed by an `app` access cannot expire later
than that app access) treated a shared access without expiry as within the limit, so a
shared token could outlive the app access that issued it.

- **BREAKING (`accesses.update`).** Clearing the expiry of a managed shared access
  (`expires: null`) while its managing app access expires is refused
  (`400 invalid-operation`, `data.requestedExpires: null`, `data.parentExpires`). Giving an
  app access an expiry (or a shorter one) while a shared access it manages has none is
  refused with `data.offendingChildren`, like a child that expires later: set an expiry
  on each listed shared access (or delete it), then retry.
- **Change (`accesses.create`).** A shared access created by an expiring app access
  without `expireAfter` now takes the app access's `expires` (it used to never expire).
  The response carries the resolved value.
- **Security (authentication).** A shared access without expiry whose managing app
  access has expired is refused with `403 Access has expired.`, which also covers shared
  accesses created before this change.
- **Security (webhooks).** A webhook no longer fires once its access has expired (or,
  for a shared access without expiry, once its managing app access has expired): it
  becomes `inactive`, as it already did when its access was deleted. An access still
  held in the server's cache was not checked at all before. Once the access is valid
  again, reactivate the webhook with `webhooks.update` (`state: 'active'`) from the same
  access or a personal token.

### Account delegation: granting an app access for a controlled account

A delegate (a parent, a caregiver) can now grant an app access on an account it
controls, the way the account owner grants one: an auth page authenticated with the
delegate token creates the app access on the controlled account and posts it back.

- **New (`accessInfo.delegation.grantedVia`).** An access created through
  `accesses.create` while authenticated by a delegate token carries a server-set
  lineage marker, and
  `access-info` reports it as
  `delegation: { isDelegatedAccess: true, controlledUsername, delegate, grantedVia: 'app' }`.
  The same applies to the shared accesses such an app creates. The audit records of
  their actions on the controlled account name the delegate (`content.delegation`),
  as for the delegate token itself. The marker cannot be set, changed or removed by
  any client, and it is kept across `accesses.update`.
- **New (`/reg/access` `actAs`).** `POST /reg/access` accepts an optional
  `actAs`: `'allow'` (the auth page may offer the accounts the user controls),
  `'deny'` (the signed-in account only) or a username to preselect. Any other value
  is a `400 invalid-parameters`. It is echoed on the `NEED_SIGNIN` poll only when
  sent.
- **New (`/reg/access` `delegation`).** An auth page that granted the access on a
  controlled account posts `delegation: { isDelegatedAccess: true,
  controlledUsername, delegate: { username, hostSlug? } }` with `ACCEPTED`;
  `controlledUsername` must equal `username`, unknown keys and non-`ACCEPTED`
  statuses are refused with `400`, and the request stays pending. It is echoed on
  the `ACCEPTED` poll and on the POST response. It is a display hint:
  `accessInfo().delegation` on the token is authoritative. Bodies without it are
  unchanged.
- **Changed (`accesses.checkApp`).** The lineage marker is not compared as app
  data, so such an access matches a later request exactly as the owner's own grant
  would. Consequence: if the account owner later signs in to the same app on the
  same device, the access the delegate granted is reused, and it ends with the
  delegation.
- **Changed, security: OAuth2 consent and CMC data grants require the account
  owner.** Those grants are written outside `accesses.create` and carry no lineage
  marker, so a delegate could create grants that outlive the delegation. A delegate
  token, or an access it granted, is now refused: `POST /oauth2/authorize/accept`
  answers `403 access_denied`, and writing `consent/accept-cmc`,
  `consent/scope-update-cmc` or `consent/request-cmc` (publishing an offer, whose
  capability and back-channel accesses are written the same way) answers `400`
  with `delegation-grant-requires-owner`.
- **Changed, BREAKING for apps granted through a delegation: detach revokes them.**
  `delegations.detachDelegate` now also deletes every access carrying the lineage
  marker (the accesses created through `accesses.create` with the delegate token,
  and what those apps created). An app that relied on keeping such an
  access after the delegation ended loses it; the account owner can grant it again.
  Accesses the account owner granted are untouched. Such accesses can otherwise be
  updated or revoked by the account owner or the delegate, and revoked by the app
  itself (no access can update itself).

### `bin/oauth-client.js create` runs on the app account's home core

The OAuth client record now stores the app account's user id instead of its username,
so `create <username>` must run on the core that hosts the account; on a multi-core
platform it refuses elsewhere and names the hosting core (it used to answer "user not
found"). `show` prints the stored `accountUserId` plus the account username resolved on
the core it runs on; `update` converts a record written by an earlier version when the
account is local. `/oauth2/token` wire shapes are unchanged. The CLI also no longer
claims that re-registering a revoked client id clears the revocation (it does not: tokens
minted before the revoke stay dead).

### Credential hand-off: one-time shared-secret delivery for `/reg/access`

An app can ask that its access token be delivered through a one-time shared secret
instead of being returned in the authorization poll, so the token never lingers in the
poll response (or in the logs of the core that answered the authorization request) and
a theft becomes detectable (the legitimate retrieve fails loudly).

- **New (`/reg/access` `credentialHandoff`).** `POST /reg/access` accepts an optional
  `credentialHandoff: 'shared-secret'`. Any other value is a `400 invalid-parameters`.
  It is echoed on the `201` and on the `NEED_SIGNIN` poll when the server understood it;
  an older core drops it and echoes nothing, so a client learns it will get the legacy
  inline delivery.
- **New (ACCEPTED `handoff`).** When a request asked for it, the `ACCEPTED` poll body
  carries `handoff: { type: 'shared-secret', key }` and a token-less `apiEndpoint`
  instead of `token`. The app retrieves the credential exactly once with
  `POST <apiEndpoint>shared-secrets/retrieve { key }`, which returns
  `{ secret: { username, token, apiEndpoint } }`; a second retrieve answers `403`
  (`shared-secret-unavailable`). Requests that did not ask for a hand-off keep the
  inline `token` and are byte-identical to before.
- **Two accept shapes.** The auth page may post the token inline as before (the server
  moves it into a one-time secret on the user's core, then keeps only the key), or, when
  the request carried no consent form, create the secret itself and post `handoff` with
  no token. Posting both `token` and `handoff`, a `handoff` on a request that did not ask
  for one, a `handoff` on a consent-form request, a malformed key, or an `apiEndpoint`
  carrying credentials are each `400 invalid-parameters` and leave the request pending.
- **Never breaks sign-in.** If the secret cannot be created (shared secrets disabled or
  forbidden on the user's core, the core unreachable, a delegated grant), the accept
  falls back to inline delivery.
- **New config (`access.handoffTtl`).** Life in seconds of the hand-off secret, default
  `600`, clamped to the request's remaining life and to `sharedSecrets.maxTtl`.

### Service info: `account` and `features.delegation`

- **New (`service.account`).** The root URL of the platform's account app
  (app-web-user-account), served in `service/info` when configured. The install
  wizard now writes it from the app-web-user-account URL it already asks for, and
  `check-config` warns when `access.defaultAuthUrl` is set without it. The lib-js
  sign-in button uses it for its "Manage my account" link.
- **New (`features.delegation`).** `true` when account delegation is available
  (`delegation.active`, on by default); an explicit `service.features.delegation`
  wins. Auth pages use it to decide whether to offer granting an app access for an
  account the user controls.

## 2.0.0-rc.22 — 2026-09-18

### `service/info.version` now reports the release on native installs too

2.0.0-rc.21 fixed the reported version for the Docker image only: a native
install that checks out a release tag still reported `2.0.0-pre.4` in
`service/info.version`, the `API-Version` header and `meta.apiVersion`, because
it reads the committed `.api-version` file. From this release on, the release
commit carries the tag in that file (the tag build refuses to publish
otherwise), so native installs report the release they run. Reported in
[#135](https://github.com/pryv/open-pryv.io/issues/135).

### Security: credentials no longer stored in the platform store replicated to every core

The platform store (rqlite) is replicated to every core of a platform, on disk.
Until this release it held live credentials: the app token of every accepted
`/reg/access` request (with the username, for up to one hour), and the OAuth2
authorization codes, refresh tokens (valid up to 90 days) and pre-minted access
tokens. Anyone able to read one core's platform data, or a backup of it, could use
them against accounts hosted on any core. Operators of multi-core platforms should
upgrade every core.

- **Changed (`/reg/access`).** A decided request (`ACCEPTED`, `REFUSED`, `ERROR`)
  stays pollable for a retention window after a poll first reads it, then its key
  answers `400 unknown-access-key`, exactly as on expiry. Default 2 minutes, new
  setting `access.terminalRetentionMs` (`0` keeps the previous behaviour: until the
  request expires). Clients that poll the outcome once or twice right away, such as
  lib-js (`AuthController` then `connectFromKey`), are unaffected; an integration
  that reads the outcome much later must do so within the window or set the option.
- **Changed (`/reg/access`).** Requests are held in memory on the core that created
  them, shared by its workers. A core restart drops the requests in flight (the user
  signs in again). The poll URL is always that core's own URL; on a multi-core
  platform without `core.url`, it is now derived from the core id instead of the
  register URL.
- **Changed (OAuth2).** The authorization-code exchange (`POST /oauth2/token`,
  `grant_type=authorization_code`) must reach the core that ran `/accept`, which is
  the documented topology (the issuer resolves to the user's home core, like the
  refresh grant). A code presented to another core now answers `invalid_grant`. Codes
  issued before the upgrade are still accepted until they expire (10 minutes), and
  existing refresh tokens keep working: each core converts its own at startup.

### `/reg/access`: `expireAfter`, `deviceName` and `token` reach the auth page again

- **Fixed.** `expireAfter` in `POST /reg/access` is the lifetime of the access to
  create, in seconds, but the server used it as the lifetime of the request itself,
  in milliseconds: an app sending `expireAfter: 3600` had 3.6 seconds to complete
  sign-in before the key became unknown. The request now always lives one hour.
- **Fixed.** The `NEED_SIGNIN` poll now returns `expireAfter`, `deviceName` and
  `token` when the app sent them, so the auth page applies them when it creates the
  access (it read them from the poll, which did not carry them, so the access was
  created without a lifetime, device name or requested token). Absent when not sent.
- **Fixed.** `accesses.checkApp` now accepts `expireAfter` and `token`, which auth pages forward
  from the auth request before creating the access, and a `null` `clientData` (what the poll
  carries when the app sent none). None of them affect the match. Without this, sign-in for an app
  that sends `expireAfter` or `token` stopped at `check-app failed (400)`.
- **Fixed (OAuth2).** When a refresh token is reused, the chain is revoked and the app is told
  through a `consent/revoke-cmc` in its inbox. That notification lacked the required `accessId`
  (and sent `reason` as a string), so the app's core refused it and the app only found out at its
  next refresh. It now carries `accessId` (the revoked data-grant), a localized `reason` and the
  relationship's correlation ids, like a user-initiated revoke.

### Native installs: use Node.js 24 below 24.19.0

On Node.js 24.19.0 and later (confirmed on 24.21), the SQLite driver installed on
that Node version aborts the whole process when a SQLite statement is
garbage-collected
(`RemoveEnvironmentCleanupHook ... Assertion (env) != nullptr`,
[nodejs/node#65446](https://github.com/nodejs/node/issues/65446)). SQLite is the
default audit engine, so a native (non-Docker) install on such a Node version can
crash at any time under normal use. `engines.node` is now `>=24.0.0 <24.19.0`,
and `INSTALL.md` shows how to install and hold a suitable version.

**Check your hosts:** run `node -v`; if it reports 24.19.0 or later, downgrade to
24.18.x and reinstall the dependencies (`npm install --ignore-scripts && npm rebuild`)
so the SQLite driver is rebuilt against the older headers. A NodeSource `setup_24.x` install or a routine `apt upgrade` lands on the
latest 24.x. The Docker image is not affected (it pins Node 24.18.0).

### Fixed

- **Concurrent logins with the same `appId` no longer hand back a dead token.**
  When two `auth.login` calls for the same user and app raced while the app's
  previous session had expired, both minted a fresh session and each overwrote
  the personal access token, so the losing call returned a token that was on no
  access and its first API request answered `403 Cannot find access from token`.
  The token rotation is now a compare-and-swap: the concurrent logins converge on
  a single live token, and the losing call drops its orphan session.
### Security: invitation tokens are stored hashed in the platform store

- **Invitation tokens are no longer stored as usable keys in PlatformDB.** They
  were keyed by their raw value, so every core's replicated PlatformDB (and its
  backups) held live invitation tokens, and `GET /reg/admin/invitations` returned
  each token as the entry `id`. Tokens are now stored under their SHA-256; the
  admin listing exposes the hash plus the description and creation info, never a
  usable token (the token is shown once, to the admin, at generation). Existing
  tokens keep working: a one-time boot migration re-keys them to their hash.

## 2.0.0-rc.21 — 2026-09-17

### CMC: an invite reports its outcome, and a refusal reaches the requester

- **Added.** The `consent/request-cmc` trigger now reports what happened to the
  invite. Its `content.status`, which used to stay `pending` / `delivered` for
  good, moves to `accepted` (with `acceptedBy`, `acceptedAt`,
  `backChannelAccessId`), `refused` (`refusedBy`, `refusedAt`, `reason`) or
  `revoked` (`revokedAt`) for a single-use invite, and to `invalidated`
  (`invalidatedAt`) for an open-link invite; `reason` is copied when the refusal
  or invalidation carries one. An open-link invite stays `pending` while it
  accepts joiners (request triggers are no longer stamped `delivered`). A socket.io monitor on the
  trigger stream sees each change.
- **Fixed.** A refusal sent through an invite link never arrived: the requester's
  core refused the delivery (`400`), so the refusing side ended `failed` with
  `cmc-handler-delivery-failed` and the requester was never told. The delivered
  `consent/refuse-cmc` now carries `capabilityUrl` (without its token) and omits
  an empty `reason`, and the requester's core records the refusal on the invite.
  Both cores need this release: an older requester core receiving the new shape
  still does not record the refusal, and the refusing side's trigger ends `failed`
  with `cmc-capability-invalid`. A refusal does not consume a single-use link: the
  same party may still accept it later (the invite then moves to `accepted` and
  loses its refusal fields).
- **Changed.** An accept or refuse whose capability URL no longer authenticates
  (`cmc-capability-invalid`: unknown or expired token) is no longer retried; the
  trigger is marked `failed` at once instead of after six attempts.
- **Changed.** Who joined an open-link invite is now the set of the requester's
  relationship accesses carrying the invite's `capabilityId`
  (`clientData.cmc.role: 'counterparty'`). The capability access's
  `clientData.cmc.capability.acceptedBy` list is no longer written or read;
  arrays on existing capability accesses are left as they are. Joins no longer
  rewrite the capability access, so concurrent accepts can no longer lose one
  another and the access stops growing. A same-party re-accept is still refused
  with `cmc-capability-already-accepted-by-you` while that relationship exists;
  `error.data.acceptedAt` is now the relationship access's creation time. Apps that
  read `acceptedBy` should list the relationship accesses instead, or use
  `@pryv/cmc` `listInviteAccepters`.
- Documentation corrected: capability accesses are listed by `accesses.get` like
  any other access (they were documented as hidden).

### CMC: open-link invites can be issued without expiry

An `open-link` invite (`capability.mode: 'open-link'`) may now be published with
`request.expiresAt: null`: the capability access is minted with no expiry and the
link keeps working until the requester ends it with `consent/invalidate-link-cmc`.
The trigger reports `capabilityExpiresAt: null`. Until now every capability was
capped at 30 days, which forced a public registration link to be re-minted and
republished monthly. Reported in
[#137](https://github.com/pryv/open-pryv.io/issues/137).

- Bounds are now per mode. `single-use` keeps [60 s, 30 d]. `open-link` accepts
  any `request.expiresAt` at least 60 s ahead, with no upper bound, or `null`.
  `cmc-capability-ttl-out-of-range` details now carry `mode`, and
  `maxTtlSeconds` is `null` for open-link. `request.expiresAt: null` on a
  single-use invite is refused with the new error id
  `cmc-capability-no-expiry-not-allowed`.
- An accept through an expired or unknown capability URL now fails with
  `cmc-capability-invalid`; current cores answer 403 there, which was previously
  reported as `cmc-handler-offer-read-failed`.
- An accept refused by the capability itself (consumed, invalidated, or already
  accepted by you) now reports that typed id as the trigger's `failure.reason`,
  instead of the generic `cmc-handler-delivery-rejected` with the id buried in
  `failure.detail`.
- Documentation corrected: the default lifetime (7 days) is a code constant, not
  an operator setting; the per-invite field is `content.request.expiresAt`
  (previously documented as `content.expiresAt`); capability accesses are not
  garbage-collected (consumed and invalidated ones are kept so a later click on
  the same URL gets a typed error, expired ones stop authenticating like any
  expired access).
- Requires event-types catalogue 1.1.2 (`consent/request-cmc` `request.expiresAt`
  is now `number | null`). A core still validating against an older catalogue
  refuses `null` with `invalid-parameters-format` at `#/request/expiresAt`;
  restart the core after the catalogue is published, or update the runtime seed
  (this release ships it).

### `contact/facebook`, `audiogram/data` and `clinical/fhir` events are accepted again

The schemas of these three event types in the event-types catalogue were malformed
(a string where a boolean belongs, and misnested properties), so the validator could
not compile them and every event of these types was refused with
`invalid-parameters-format`, whatever its content. The published catalogue is repaired
and both copies bundled with the server are refreshed from it: valid events of these
types are now accepted, and their content is validated (`contact/facebook` requires
`id`; `audiogram/data` requires `sensitivityPoints`, `start` and `end`, each point a
`frequency`; `clinical/fhir` requires `displayName` and `clinicalType`, and its `fhir`
object `identifier` and `resourceType`). A core running an earlier release that loads
the published catalogue at startup is fixed for `contact/facebook` only: it merged the
download into its bundled list deeply, which kept the misplaced keys of the other two
types. A core now applies each downloaded type (and extras, classes and sets entry)
whole instead, still keeping entries the download does not carry, so a schema repaired
upstream reaches it. The catalogue's `numset/*` schema was also rewritten;
`numset/...` types remain unvalidated, as before.

### HF series requests on raw deploys answer 504 when the HFS worker stalls

On deployments where the API process itself routes HF series traffic to the
co-located HFS worker (no nginx in front), a worker that stays silent for 60 s on a
request now gets that request answered with `504` and the JSON error
`unexpected-error` ("HFS upstream timed out"), or the response cut if the worker
stalls after it started answering. Before, the client waited until its own timeout.
The bound is idle time on the worker connection, so long uploads and long query
answers whose bytes keep flowing are never cut; a client that itself stops sending or
reading for 60 s is cut the same way. It matches the 60 s the documented nginx front
applies to the same traffic. nginx-fronted deployments are unaffected.

### Event content validation no longer falls back to a 2023 type list

A core validates event content against its built-in event-type list until its
startup download of the published catalogue succeeds, and for as long as it runs
if that download fails. The built-in list dated from October 2023, so on a core
that could not reach the catalogue, and on every core during its startup window:

- 23 current types were unknown, and unknown types are accepted with ANY content.
  They are now validated: for example a `concentration/mmol-l` event whose content
  is not a number was accepted and is now refused with `invalid-parameters-format`.
  The affected types include `concentration/*`, `consent/*-cmc`,
  `notification/*-cmc`, `message/chat-cmc`, `calendar/ical-event`,
  `encrypted/aes-256-gcm`, `encrypted/ecies-aes-256-gcm` and `shared-secret/item`.
- `series:` events of those 23 types were refused as an unknown series type; they
  are now accepted.

Cores that reached the catalogue at startup already behaved this way after the
download, so nothing changes for them past startup. The legacy
`density/g-dl`, `density/mmol-l` and `density/mg-dl` types, renamed to
`concentration/*` in the catalogue, remain accepted everywhere.

### CMC: two legacy lookups read the wrong event

Two fallback paths looked an event up by id with a query that does not filter
on id, so they read the account's newest event instead:
- a peer accept that carries neither the requester's origin stream nor its app
  code (older accepters) could be anchored under an unrelated app scope;
- a withdrawal on an open link for a relationship minted before the capability
  id was recorded could fail to clear the subject from that link (so they could
  not consent again through it), or clear them from another offer.
Both now read exactly the event named, and only when it is a
`consent/request-cmc`.

### CMC: approving a collector's scope request now changes the grant

A user answering a collector's `consent/scope-request-cmc` with
`consent/scope-update-cmc` `{ scopeRequestEventId, accept: true }` saw the
trigger reach `status: 'completed'`, and the approval page report success, while
the data-grant kept its old permissions: only answers that restated `accessId`
and `newPermissions` were applied, and `completed` reflected delivery to the
collector, not a change. Reported in
[#136](https://github.com/pryv/open-pryv.io/issues/136).

Now:
- The answer is resolved against the request **as it arrived on the user's
  account**. The permission set and the grant to change come from that request,
  never from the answer. The request must have been written by the collector's
  grant serving that collectors stream, and the answer must be written on the
  same stream, so one collector's request can never widen another collector's
  grant, and a request the user wrote themself cannot be approved into a grant.
- The trigger records `accessId`, `newPermissions` (the user-facing set now in
  force) and `applied: true`; **`completed` means the grant changed**. A
  refusal (`accept: false`) completes with `applied: false`. The collector
  receives the same content.
- The collector's completed `consent/scope-request-cmc` trigger carries
  `content.remoteEventId`: the id the request has on the user's account. That is
  the id the user side must answer (and the one to put in a hand-off link);
  answering the collector-side id fails with `cmc-scope-request-not-found`.
- New failure reasons on the trigger: `cmc-scope-request-not-found`,
  `cmc-scope-request-not-from-peer`, `cmc-scope-request-stream-mismatch`,
  `cmc-scope-request-expired`, `cmc-scope-request-already-answered`,
  `cmc-scope-request-invalid`, `cmc-scope-update-target-not-counterparty`,
  `cmc-scope-update-target-stream-mismatch`, `cmc-scope-update-nothing-to-apply`.
- A scope update that names nothing to apply (no request reference and no
  `newPermissions`, or an answer without `accept`) now fails instead of
  completing. A self-initiated update with an explicit `accessId` must name the
  CMC counterparty grant serving the collectors stream it is written on.
- The outcome (`applied`, `accessId`, `newPermissions`) is written to the
  trigger before the collector is contacted, so a client polling the trigger
  sees it while delivery is still in flight.

### CMC: accepting no longer fails when the app scope stream does not exist

`consent/accept-cmc` written on a `:_cmc:apps:<app>[:<path>]` stream the
accepter never created failed with `unknown-referenced-resource`, naming the
stream rather than the cause, for every participant of a collector that had not
arranged for it. When written with a **personal** token, `consent/accept-cmc`
and `consent/refuse-cmc` now create the missing scope chain (marked
`clientData.cmc.autoProvisioned`). App and shared tokens get no provisioning.
Reported in [pryv/app-web-user-account#2](https://github.com/pryv/app-web-user-account/issues/2).

### Auth requests: a `consent` sidecar, and the grant is now checked

`POST /reg/access` accepts one new optional top-level object:

```json
{
  "requestingAppId": "my-app",
  "requestedPermissions": [
    { "streamId": "diary",  "level": "read", "defaultName": "Journal" },
    { "streamId": "weight", "level": "read", "defaultName": "Weight" }
  ],
  "consent": { "allowUserChoice": true, "mandatory": ["diary"], "optIn": ["weight"] }
}
```

`consent.mandatory` and `consent.optIn` name permission ids (a stream
permission's `streamId`, a feature permission's `feature`);
`consent.allowUserChoice` means the same thing it means in an OAuth2 or CMC
offer. The annotations travel BESIDE the entries rather than inside them so
that `requestedPermissions` stays exactly what it has always been: the auth
page forwards those entries verbatim to `accesses.checkApp`, whose schema
rejects unknown per-entry fields, and an annotation written inside an entry
would fail there against servers and auth pages already deployed.

The server resolves the pair into a consent form and echoes it, as
`consent`, on the `201` and on the `NEED_SIGNIN` poll. That echo is also how
an app can tell whether the server understood the annotations: an older core
ignores the field and answers without it, and the flow degrades to
all-or-nothing rather than failing.

**`POST /reg/access/:key` with `status: ACCEPTED` now verifies the grant, but
only for a request that carried a `consent` sidecar.** The server reads the
access behind the posted token (locally, or on the user's own core when the
platform hosts them elsewhere, never at the host named in the posted
`apiEndpoint`) and checks it against the consent form with the same rule the
OAuth2 and CMC accept paths use. Two new answers:

- `400 invalid-consent-grant` with `data.reason` one of `token-invalid`,
  `not-app-access`, `empty-grant`, `not-subset`, `choice-not-allowed`,
  `mandatory-refused`, and `data.offending` listing the entries at fault for
  the last three. The access request is left open, so a page can correct the
  grant and post again.
- `503 consent-check-unavailable` with `data.reason` one of
  `core-unresolvable`, `core-unreachable`, `storage-error`, when this server
  could not perform the check at all. The request is unchanged and the post
  can be retried. This is deliberately not a `400`: a check that could not
  run says nothing about the access, and a page that deletes the access it
  just minted on a rejection must not be told a good access is bad.

**A request without `consent` is unaffected in every respect**: no new
validation on create, no `consent` key in either response body (absent, not
`null`), and no check on accept, so the long-standing opaque-token contract
of the accept endpoint still holds for existing integrator UIs.

### Consent offers: an `optIn` annotation beside `mandatory`

A permission entry in a consent request or offer (`consent/request-cmc`,
`consent/scope-request-cmc`, and the offer embedded in an OAuth2 authorization)
may now carry `optIn: true` beside the existing `mandatory: true`. The two
annotations give a requester three ways to present an entry to the user:

| annotation | meaning on the consent screen |
|---|---|
| `mandatory: true` | required: the user cannot leave it out, the screen locks it |
| neither | optional, shown pre-selected (unchanged: what every optional entry does today) |
| `optIn: true` | optional, shown NOT pre-selected |

`optIn` is display-only. It decides how the screen opens, never what may be
granted, so the accept check returns the same verdict with or without it: an
opt-in entry the user leaves unticked is simply an entry that is not in the
grant. Setting both annotations on one entry is a contradiction and is rejected
where the offer is read (`400 invalid_scope` on the OAuth2 path,
`cmc-offer-invalid-permissions` on the CMC path).

Nothing changes for a request that carries no annotation, and neither annotation
ever reaches a minted access: both are stripped before the access is created.
Cherry-picking still requires the offer's `allowUserChoice`; without it a consent
remains all-or-nothing.

### SECURITY — the PostgreSQL audit engine returned audit rows across accesses

Reading the audit trail applied **no stream filter** when `storages.audit.engine`
is `postgresql`. Any access could therefore retrieve the account's audit rows for
**other** accesses: an app granted one narrow permission could see which API
methods the account owner called, when, and with what query. Accounts on the
default `sqlite` audit engine were never affected, and no data outside the audit
trail was exposed.

⚑ **Who is affected:** deployments where `storages.audit.engine` is
`postgresql`. The install wizard selects that engine whenever PostgreSQL is
chosen, so a platform installed with PostgreSQL through the wizard is affected
unless the setting was changed. Check `storages.audit.engine` in your
configuration; if it is `sqlite` (the default), you were not affected.

The filter was read as a flat list while every store is handed the normalised
nested form, so no condition was built — and the code treated "no condition" as
"no filter" rather than as an error. Fixed by reading the normalised form, and by
making an unreadable filter **deny** instead of returning everything: a filter
that degrades to "return all rows" is the wrong failure mode for an
authorization boundary.

The same change anchors stream-id matching between separators. Before it, a
stream id that was a suffix of another could match it.

**No action is required beyond upgrading**; no stored data is altered.

### Cross-core delegation no longer requires an explicit `core.url`

On a multi-core platform, every cross-core `delegations.*` call failed with
`400 delegation-unknown-core` ("Could not resolve the delegate account core
endpoint") unless the operator had configured an explicit `core.url` on each
core. Resolving the delegate's core read the peer's registry entry directly,
where a URL is recorded only when that peer was given an explicit `core.url` —
which neither the configuration wizard nor the bootstrap bundle writes. So on a
dns-active platform the lookup could not succeed, and the relationship could
never be created. Same-core delegation was unaffected.

Resolution now goes through the same helper the rest of the API uses, which
prefers a peer's advertised URL and otherwise derives it from the core id and
the platform DNS domain. Deployments that had set `core.url` as a workaround
keep working unchanged and may now drop it. Where neither an advertised URL nor
a domain is available the call is still refused with `delegation-unknown-core`,
rather than being delivered to the calling core itself. Reported via
[#134](https://github.com/pryv/open-pryv.io/issues/134).

### Account email can no longer be written through the events API

- **BREAKING**: `events.create` and `events.update` targeting the account email
  stream (`:system:email`) are now refused with `400 invalid-operation`
  (`forbidden-account-email-event`, `data.streamId` set to the stream id). The
  primary email carries account-wide coordination — platform uniqueness, the
  multi-email container lockstep, the verification lifecycle and format
  validation — that only `account.update` performs. Writing it through the
  events API bypassed that coordination; a delegated (app/shared) access holding
  `contribute` on the visible email stream could change the login email and,
  with it, where a password-reset mail is sent. Use `account.update` (its
  `email` field, or the `emails` operations object) to change the address.
  **Reading** `:system:email` is unchanged. Refused for all access types,
  personal included, so `account.update` is the single coordinated writer.

### `accesses.update` now validates account-stream permissions like `accesses.create`

- **BREAKING**: `accesses.update` now applies the same account/system-stream
  permission validation as `accesses.create` — an unknown system stream, a
  non-visible account stream, or a level higher than `contribute` on a visible
  account stream is refused with `400 invalid-operation` (same messages and
  `data.param` as create). Previously the update path accepted permission
  changes without these checks, so a permission that create refuses could be set
  via `PUT`. The request fails identically for the account owner's own personal
  token, so this is a validation gap rather than an authorization change. An
  update that omits `permissions` leaves the stored permissions untouched; when
  `permissions` is present the whole submitted set is validated.

### Account-stream permissions: clearer error, corrected docs

- **BREAKING (error contract)**: `accesses.create` with a permission on an
  account stream id that is not defined on the platform (`:_system:...` or
  `:system:...`) now returns `400 invalid-operation`, with a message stating the
  prefix rule and `data.param` set to the offending id, instead of a bare
  `403 forbidden`. The request failed identically for the account owner's own
  personal token, so it was never an authorization failure. A permission on a
  hidden account field still returns `400 invalid-operation` with the
  `denied-stream-access` message, so the two cases stay distinguishable, now by
  message and `param` rather than by status. Reported via
  [#131](https://github.com/pryv/open-pryv.io/issues/131).

### Docs corrected

**Correction to the "System streams refactor" notes further down:** they listed
`:_system:email` among unchanged system stream ids. That id does not exist. The
email account field is platform-defined and its id is `:system:email` (customer
prefix); only built-in fields such as `language`, `appId`, `invitationToken`,
`referer` and `storageUsed` take `:_system:`. The original line is annotated in
place. The same wrong spelling has been corrected in the CMC README, in the
email constants module header, and in the account datastore's field-name
examples. Reported via
[#131](https://github.com/pryv/open-pryv.io/issues/131).

### `service/info.version` now reports the released build, not a frozen value

`GET /service/info` returned `version: "2.0.0-pre.4"` on every Docker release, and
the same stale value went out as the `API-Version` response header and as
`meta.apiVersion` on every response body. The value is there for capability
negotiation (SDKs branch on `>= 1.6.0`), so a version that never advanced meant a
client could not tell which build a core was running, and any future version gate
would have compared against a frozen number.

- Docker release images now stamp their version file from the image tag at build
  time, so the three surfaces above report the released tag (e.g. `2.0.0-rc.21`).
  Local and from-source runs are unchanged: they keep the checked-in dev-line
  value, which is honest for a non-release build.
- No API shape change: the fields are the same, they now carry an accurate value.
  Operators who read `service/info.version` (or the `API-Version` header) to
  identify a deployed build can now trust it on released images.

### A core that cannot load the event-types dictionary now refuses unknown types

If the boot-time fetch of the published event-types dictionary
(`service.eventTypes`) failed, the core started up healthy and ran for the rest of
its lifetime on the embedded fallback set. Because unknown types were accepted
without content validation, this surfaced as a silent, permanent loss of
validation rather than an error: every type present in the published dictionary
but absent from the embedded set was written with no schema check.

- **BREAKING (degraded state only)**: while the published dictionary has never
  loaded, `events.create` / `events.update` now **refuse** an unknown event type
  with `400 invalid-operation` (`data.type` set to the type) instead of accepting
  it unvalidated. A core that loaded the dictionary is unaffected: an unknown type
  is still accepted there as a genuinely new free type. In other words, the change
  is visible only on a core that booted without its dictionary, and it converts a
  silent under-validation into an explicit refusal.
- The core no longer stays silently degraded: a failed initial fetch is logged at
  `error` (not `warn`) and retried in the background with backoff until it loads,
  at which point unknown types are validated again.
- **New admin endpoint** `GET /system/event-types-status` (admin-key gated) reports
  the dictionary's loaded state (`degraded`, `source`, `version`, `embeddedVersion`,
  `lastSuccessAt`, `lastAttemptAt`, `lastError`) so operators can alert on a core
  running on its fallback. On a clustered core each worker holds its own dictionary
  state, so during a partial recovery successive calls may report `degraded`
  differently until every worker's retry has landed. Reported via
  [#138](https://github.com/pryv/open-pryv.io/issues/138).

## 2.0.0-rc.20 — 2026-09-15

### CMC: a revocation now ends both halves of the relationship

Withdrawing consent was only half enforced. Each side deleted the access the
PEER was using against its own account, but the access the withdrawing side
itself held on the peer's account survived, because the receiving server ran no
teardown. So after a withdrawal both parties considered the relationship over
while a live token still read the counterparty's data, until that side's app got
around to deleting it. The implementers' guide documented this and asked
integrators to delete their own half; that is no longer necessary.

- When a `consent/revoke-cmc` arrives, the receiving server deletes the access it
  arrived through, plus any sibling access serving the same relationship (same
  stamped counterparty and same `scopeStreamId`). A relationship can be served by
  several grants, and each of those handed out a working token.
- Identity comes only from the access the arrival authenticated with, never from
  the event's content, so a peer can only ever destroy what it already holds on
  that account. Legacy accesses that carry no scope are never swept.
- ⚑ **Behaviour change for integrators:** an access you hold for a relationship
  is deleted out from under you when the peer withdraws. Drop cached endpoints on
  seeing a `consent/revoke-cmc` arrival; a request with such a token now fails
  authentication rather than returning data. Deleting your own half is still
  harmless (it is idempotent) but no longer required.
- Unchanged: anchor streams are preserved, delivery stays best-effort, and a
  revocation that cannot be delivered leaves the peer's half standing.

### CMC: forwarded revocations carry ids the receiving side can match

`content.accessId` on a revoke arrival is the sender's access id on the sender's
own account, so it matches nothing the receiver holds. The receiving server now
adds the receiver's own handles for the relationship, using the names each side's
app already knows: `backChannelAccessId` + `inviteEventId` on the requester side,
`dataGrantAccessId` + `offerEventId` + `acceptEventId` on the accepter side, and
on both `scopeStreamId` (derived from the receiver's own state, not the peer's
claim) plus `revokedAccessIds`, the accesses the teardown destroyed.

Ids that cannot be resolved are absent rather than null, a value the peer supplied
is never overwritten, and `accessId` keeps its meaning. The requester's
back-channel access is also stamped with `offerEventId` / `inviteEventId` at mint,
so a peer running an older build still receives something matchable.
## 2.0.0-rc.18 — 2026-09-15

### Account delegation — guardian/caregiver-controlled accounts (`delegation:active`, default on)

An account can now be controlled by one or more other accounts ("delegates") — for
example a parent managing a child's account until majority, or a trusted adult
managing a dependent person's account. A delegate holds a personal-class token over
the controlled account that is owner-equivalent for data and account management,
with one reserved exception: it cannot remove a delegation. Removing a delegation
("detach") requires a genuine login on the controlled account (a personal token
obtained from that account's own credentials), so the owner always keeps ultimate
control.

- New `delegations.*` methods (routes under `/<username>/delegations`):
  `requestAttach`, `acceptAttach`, `refuseAttach`, `cancelInvite`, `listDelegates`,
  `listControlled`, `getToken`, `createAccount`, `detachDelegate`,
  `dismissControlled`. `detachDelegate` and `cancelInvite` require a genuine
  (non-delegated) personal login; `getToken` and `createAccount` are delegate-side.
- Attaching an existing account is controlled-account-initiated: the account that
  wants to be controlled requests attachment (status `invite`); the prospective
  delegate accepts (`active`). An account may have multiple delegates.
- Create-from-delegate: a delegate can create a brand-new controlled account, active
  immediately, with optional email and optional password (an email is not required;
  without a password the account is reachable only through its delegates until a
  credential is set).
- Cross-core (same platform): a delegate and the controlled account may live on
  different cores; the two core-to-core steps are admin-key gated.
- `access-info` gains an additive `delegation` field describing a delegated access
  (controlled username + delegate identity); the audit trail attributes each
  delegate's actions (each delegate acts through its own token, audited on the
  controlled account, on both same-core and cross-core issuance).
- New config `delegation:active` (default true); when off, the methods are not
  registered and the feature is inert.
### Email verification is now on by default (general availability)

This supersedes the 2.0.0-rc.17 entry "Email verification now ships OFF by
default (beta)": that entry stays as the record of what rc.17 did, but its
guidance no longer applies. The "(beta)" qualifier on the rc.17 entry "Multiple
emails per account (beta)" is likewise lifted: the feature, its templates, its
verification page in the reference account app and its API surface are now
general availability.

`services.email.enabled.verifyEmail` defaults to `true`. **Upgrading does not
stop a working configuration from booting:**

- If your configuration sets `verifyEmail: true` explicitly, nothing changes:
  `auth.emailVerificationPageURL` remains required and the core refuses to boot
  without it, as before.
- If your configuration does not mention `verifyEmail`, the default now applies.
  When `auth.emailVerificationPageURL` is set and mail is configured,
  verification links are sent for addresses added to an account. When the URL
  is missing, or `services.email` is incomplete, the core boots, logs one
  warning at every start, and keeps the feature off until the missing keys are
  set (`bin/check-config.js` reports the same warning). Set
  `verifyEmail: false` to turn the feature off without the warning.
- If your configuration sets `verifyEmail: false`, nothing changes.

"Mail is configured" is decided from config alone, with no SMTP probe: for
`method: in-process` it means `services.email.smtp.host` is set; for
`microservice` and `mandrill` it means `services.email.url` and
`services.email.key` are set. The sender (`services.email.from`) is NOT part of
that test — it matters for deliverability, but a deployment that was sending
mail without one keeps sending mail. The same predicate now answers for the boot
check, `bin/check-config.js`, the runtime send path and `service.info`, so those
four can no longer disagree about whether a verification mail would go out.

`GET /service/info` now always carries `features.emailVerification:
{ atRegistration, onAccount }`. `onAccount` is `true` only when the
verification-link flow is live on this platform (flag on, page URL set, mail
configured); clients use it to show or hide "send verification link" actions.
`atRegistration` is `true` when a verified address is required to create an
account (see the registration gate entry).

### Email verification at sign-up (optional)

Operators can now require a verified email address before an account is
created. Off by default; a stock deployment is unchanged.

- New config `account.emailVerification.requireAtRegistration` (default
  `false`). When `true`, `POST /users` refuses a registration that does not
  carry an `emailProof` obtained through the two new public endpoints below
  (`403 forbidden`, `data.emailVerificationRequired: true`), and refuses an
  empty email address (`400 invalid-parameters-format`). Admin-created
  accounts (`system.createUser`) are never gated. The core refuses to boot when
  the gate is on and `services.email` is incomplete, and a mail delivery
  failure at request time blocks that registration rather than letting an
  unverified account through. Tuning keys, all under
  `account.emailVerification`: `registrationCodeMaxAgeMs` (10 min),
  `registrationCodeMaxAttempts` (5), `registrationCodeResendCooldownMs`
  (60 s), `registrationCodeDailyLimit` (10), `registrationCodeFailuresPerDay`
  (20), `registrationProofMaxAgeMs` (30 min).
- `POST {register}/email-challenge` `{ email, language? }` mails a one-time
  8-character code to the address (`200 { sent: true }`; `409
  item-already-exists` when an account already owns the address; `429
  too-many-attempts` with `data.retryAfterSeconds` on the per-address
  cooldown, daily cap or failure budget). `POST
  {register}/email-challenge/verify` `{ email, code }` exchanges a correct code
  for a single-use `emailProof` (`401 invalid-access-token` with
  `data.attemptsRemaining` on a wrong or expired code; `429` once the code's
  attempts are exhausted). Both answer `403 forbidden` with
  `data.emailVerificationRequired: false` while the gate is off. The code is
  never stored, only its hash; a proof is bound to the address it was issued
  for and to one registration.
- **Rate limits are keyed on the target address**, because the endpoint is public
  and carries no caller identity. That is a deliberate trade-off with a
  consequence worth knowing before you enable the gate: someone who knows an
  address that has no account yet can spend its daily budget, which both mails
  that address a few codes and keeps it from signing up until the window rolls.
  The caps are sized to stop bulk abuse, not a targeted nuisance. Put a per-IP
  rate limit in front of the registration endpoints at your edge if that matters
  to you.
- `GET /service/info` `features.emailVerification.atRegistration` is `true`
  while the gate is on (the field itself is always present, see the general
  availability entry above).
- An address proved this way is recorded with `verificationMethod:
  'email-code'`, a new proved value alongside `'email-link'` and `'operator'`
  (it counts as proved ownership for third-party sign-in linking). Accounts
  created while the gate is off keep `'registration'`, as before.
- The mailed verification link for addresses added to an existing account now
  also carries `username` (`<emailVerificationPageURL>?verifyToken=…&username=…`)
  so a landing page can address `/:username/account/verify-email` without an
  email lookup. Existing links keep working. The parameters are appended with
  the right separator, so a page URL that already carries a query keeps its own
  parameters intact.
- New template key `services.email.emailChallengeTemplate` (default
  `email-challenge`).

### Mail templates now ship with the server

In-process mail (`services.email.method: in-process`) previously relied on an
operator-provided Pug directory; the documented "bundled default set" did not
exist, so a fresh deployment could not send any mail until templates were
added by hand. The server now ships `welcome-email`, `reset-password`,
`verify-email` and `email-challenge` templates in English and French and seeds
them into PlatformDB on first boot when `services.email.templatesRootDir` is
empty. Deployments that already hold templates are untouched (seeding only
runs on an empty store). `bin/mail.js templates seed` defaults to the bundled
set when `--from` is omitted.

## 2.0.0-rc.17 — 2026-09-11

### Third-party sign-in (OIDC relying party) — OFF by default (beta)

Pryv.io can now act as an OpenID Connect **client**, letting an account holder
sign in through an external identity provider (e.g. Google) that the operator
configures. Inert unless enabled (`sso.enabled: true`) with at least one
provider; a stock deployment is unaffected.

- New config `sso.*`: `enabled` (default false), `landingPageURL` (the auth-app
  page that receives the sign-in hand-off; required when enabled),
  `callbackBaseURL` (optional; the IdP-registered redirect base), and a
  `providers` allow-list keyed by provider id (`issuer`, `clientId`,
  `clientSecret`, `label`). Distinct from the legacy `auth.ssoCookie*`
  trusted-app keys (a name collision to be aware of).
- New routes `GET /auth/sso/:provider/start` and `/callback`, plus a public
  `GET /auth/sso/providers` descriptor (id + label only) for the sign-in buttons.
- A first successful sign-in links `(provider, subject)` to the matching account,
  and ONLY when that account has PROVED ownership of the IdP's verified email;
  later sign-ins ride the link. Fail-closed: an account whose address was never
  inbox-proved cannot be taken over by an IdP identity.
- The minted session is handed to the auth app through a one-time shared secret,
  so the session token never appears in a redirect URL; `sharedSecrets.enabled`
  is therefore required (boot-refused otherwise). With MFA active, only the
  factor-gated `mfaToken` is handed off and the real token is released after
  `mfa.verify`.
- Operator link management: `bin/sso-link.js` (list / show / unlink).
- id_token authenticity relies on TLS + client-secret (openid-client default per
  OIDC §3.1.3.7); the per-validation JWS signature check is an opt-in
  defense-in-depth option.

### Fixes

- **Consent enforcement:** an OAuth2 authorization accept no longer mints an access
  through a consent that is refused or via an invalidated link. The accept keys on the
  consent handshake's terminal outcome, so a data-grant that is rolled back on a peer
  refusal is never observed as a success.
- **Consent revoke notification:** when several data-grants serve one relationship (a new
  grant is minted on each re-accept), the peer back-channel is now stamped on the newest
  grant awaiting one, and delivery/revocation resolve to the grant that knows the peer, so
  a revoke reliably notifies the peer instead of reporting `peerNotified: false`
  ([#129](https://github.com/pryv/open-pryv.io/issues/129)).
- **Stream-id validation:** `accesses.create` now rejects a creation stream-id with
  non-forbidden junk after a valid prefix, or longer than 100 characters, as its error
  message already promised (the validation regex was unanchored)
  ([#130](https://github.com/pryv/open-pryv.io/issues/130)).
- **Security:** runtime dependency bumps off high-severity advisories (multer, nodemailer,
  sharp; plus morgan).

## 2.0.0-rc.16 — 2026-09-04

_(supersedes the 2.0.0-rc.15 tag, which was cut from a commit that failed CI and was never published.)_

### MFA: per-account failed-attempt limit (brute-force hardening)

The failed-second-factor limiter now also accrues PER ACCOUNT, not only per pending
MFA session. Repeated wrong codes across repeated logins no longer reset the budget:
once an account reaches `services.mfa.attempts.perAccount` failed verifications within
`perAccountWindowSeconds`, the MFA step is locked for `lockoutSeconds` and `mfa.verify`,
`mfa.confirm` and `mfa.challenge` return `429 too-many-attempts` (with a `Retry-After`
header). Password login itself is not locked, and already-issued access tokens keep
working; only the second-factor step is throttled, so a password-holder cannot use it
to lock a user out.

- New config `services.mfa.attempts`: `perSession` (default 5, the previous fixed
  limit), `perAccount` (default 20; set `0` to disable the per-account limit),
  `perAccountWindowSeconds` (default 900), `lockoutSeconds` (default 900). Defaults
  preserve existing per-session behaviour; the per-account limit is new but generous.
- New error `too-many-attempts` (HTTP 429) on the MFA verify/confirm/challenge endpoints.
- A locked account recovers automatically when `lockoutSeconds` elapses, or immediately
  via `mfa.recover` (recovery code + password) or the admin `system.deactivateMfa`.
- This supersedes the "Known limitation" noted under 2.0.0-rc.14: the per-account limit
  described there now ships, so an edge rate-limiter is no longer the only remedy.

## 2.0.0-rc.14 — 2026-09-02

### MFA: server-side TOTP (authenticator apps) enabled by default, over SMS

MFA is no longer SMS-only, and it is now **on by default**. A server-side TOTP
factor (RFC 6238, authenticator apps such as Google Authenticator / 1Password)
is built in and works out of the box with no configuration (in-process, no
external service). It is the default method; SMS continues to work unchanged and
stays off until an operator configures it.

**Behavior change: MFA is active by default.** `services.mfa.active` now ships
`true`, so the `mfa.*` endpoints are live and any user can self-enrol TOTP.
Nothing is forced: a user with no enrolled factor logs in exactly as before
(login only challenges confirmed enrolments). To turn MFA off entirely, set
`services.mfa.active: false`. **Legacy deployments upgrade unchanged:** a config
with the legacy `services.mfa.mode: single|challenge-verify` takes precedence
over the new default, so an SMS deployment keeps its SMS second factor
(byte-identical) until it migrates off `mode`. `auth.login` now performs one
extra profile read per login (to detect enrolment) that was previously skipped
when MFA was off.

**service-info advertises active MFA methods.** `service.info().features.mfa =
{ methods: [...] }` lists the active methods, default-method first (`[]` when
MFA is off; the field is absent only on older cores). Clients (e.g. the account
UI) use it to offer only the methods the operator actually enabled rather than
advertising SMS on a server with no SMS provider.

- `mfa.activate` accepts an optional `method` (`totp` | `sms`, defaulting to the
  operator's configured `defaultMethod`). For TOTP it returns, alongside the
  `mfaToken`, an `otpauthUri` (for a QR code) and the Base32 `secret` (for
  manual entry). `mfa.confirm` then verifies the first code and returns the
  recovery codes, as before.
- `auth.login` now also returns `mfaMethod` (`totp` | `sms`) next to `mfaToken`
  so clients can prompt for the right factor; `mfa.challenge` echoes `method`.
- New config `services.mfa`: `active` + `defaultMethod` + `methods.{totp,sms}`
  (TOTP `digits`/`periodSeconds`/`driftSteps`/`issuer`/`secretsKey`). The legacy
  single-valued `services.mfa.mode` (`disabled`/`challenge-verify`/`single`) is
  still honoured via an in-memory shim and takes precedence over the
  active-by-default, so existing deployments need no change.
- TOTP secrets are stored encrypted at rest; a wrong code is rejected as
  `invalid-mfa-code`, a used code cannot be replayed (guard is enforced against
  the stored step, so concurrent sessions cannot re-use a code), and repeated
  failures invalidate the pending MFA session. TOTP raises the deployment to a
  clean NIST 800-63B AAL2 posture without any third-party service.

**Migration note.** A legacy `services.mfa.mode: single|challenge-verify` config
keeps working unchanged: the normalizer gives `mode` precedence over the
active-by-default, so SMS-enrolled users keep their SMS factor. To adopt the
multi-method model (and gain TOTP), remove `mode` and use
`active`/`defaultMethod`/`methods`. **To keep MFA off after upgrading, set
`services.mfa.active: false`** — a bare `mode: disabled` no longer suffices (it
is indistinguishable from the shipped default, which also carries
`mode: disabled`). If a deployment ends up MFA-active with a
user whose enrolled method is not active server-side, that login proceeds
without a second factor and logs a `warn` (a config mistake to catch, not a
silent state).

**Known limitation.** The failed-attempt limiter is per MFA session (5 tries),
not a per-user rate limit; a caller who can re-authenticate gets a fresh budget.
Front with login/rate-limiting at the edge for high-assurance deployments.

### Concurrent `streams.create` of the same id returns `item-already-exists`, not a raw DB error

When two clients raced to create the same stream id, the loser could receive a
`500 unexpected-error` leaking the storage engine's unique-constraint violation
(e.g. `duplicate key value violates unique constraint "streams_pkey"`) instead of
the documented `item-already-exists`. The database constraint is now mapped to a
`409 item-already-exists` on the concurrent path too, identically to a sequential
duplicate create, so clients no longer have to match on an unstable database
message string. Fixes #126.

### Attachment uploads are now bounded by `uploads.maxSizeMb` (413 on overflow)

`uploads.maxSizeMb` previously bounded only JSON request bodies; multipart
attachment parts were unbounded at the application level, so a deployment
without a size-limiting reverse proxy in front accepted attachments of arbitrary
size. The configured limit now applies to the multipart path as well: both the
uploaded file part and the non-file (JSON) part are capped at `uploads.maxSizeMb`
(the latter previously fell under multer's silent 1 MB default). Previously an
oversized file part was accepted outright and an oversized multipart JSON part
surfaced as an opaque `500`; both now return a readable
`413 { error: { id: 'payload-too-large' } }` carrying `data.limitMb`.

**Operator note:** a deployment that was relying on unbounded attachment uploads
(over 50 MB, no proxy limit) will now receive `413` until `uploads.maxSizeMb` is
raised. Fixes #125.

### OAuth2 accept: a peer-rejected consent accept now returns 400, not 500

When the data holder rejects the consent accept during the OAuth2 authorize
flow (for example the shareable link already recorded this accepter, or a
single-use link was already consumed), the `/oauth2/accept` endpoint now returns
`400 { error: 'invalid_grant', error_description: 'consent accept rejected: <id>' }`
carrying the peer's machine-readable reason (a `cmc-capability-*` id), instead of
a bare `500 server_error`. Delivery timeouts and other genuine server faults
still return 500.

### Consent withdrawal no longer blocks re-consent through the same shareable link

A subject who withdrew consent for a relationship established through an open
(multi-use) shareable link was left recorded as an accepter of that link, so a
later attempt to re-consent through the same link was refused. Withdrawal now
clears that record, so re-consent through the same link works again. Consumed
single-use links are unaffected (they stay spent by design).

### Email verification now ships OFF by default (beta) — opt in explicitly

⚠ **Read this if your configuration does not set
`services.email.enabled.verifyEmail`.** Enabling that sub-feature makes
`auth.emailVerificationPageURL` a **required** configuration key, and the core
refuses to boot when a required key is unset. Because the sub-feature shipped
`true` by default, a deployment that had been valid for months could stop
booting on upgrade without its operator changing anything. It is now `false` by
default, so an upgrade can no longer invalidate a working configuration.

**Opt in with both keys — neither works without the other:**

```yaml
services:
  email:
    enabled:
      verifyEmail: true
auth:
  emailVerificationPageURL: 'https://<your-auth-ui>/verify-email'
```

**If you rely on email verification today, this flips it OFF for you.** That
includes deployments layering the shipped production configuration, where the
sub-feature was previously on. Add the two keys above to keep the behaviour.

**Behaviour while it is off:** `account.update` still records an added address
as pending, but no verification mail is sent, and the resend operation reports
success without delivering anything. Addresses therefore stay unverifiable
until the feature is turned on. This is unchanged logic — only the default
moved — but it is easy to mistake for a mail-delivery fault.

Operators who worked around the boot failure by pinning
`services.email.enabled.verifyEmail: false` in a host configuration can drop
that pin; it now matches the default.

### Observability rebuilt: no third-party agent, telemetry built from a fixed allow-list, any OTLP backend

⚠ **If you enabled the optional APM integration in an earlier version, read
this.** The vendor agent's scrubbing configuration was placed in a file the
agent does not look for, so it was **never loaded**, and affected deployments
ran on the agent's built-in defaults: the vendor received request URLs, the
`Host` header, route parameters (including the username as a first-class
attribute), obfuscated SQL, and **forwarded application log records including
their message text**. Assume that behaviour applied for as long as the
integration was enabled, and check what your provider account holds; ingested
telemetry usually cannot be deleted on demand.

That defect is fixed, but the response went further than a fix. Configuring an
agent that instruments everything means enumerating what must *not* leave, and
anything overlooked (or added by the next agent release) leaves by default.
**The integration is now built the other way round: no third-party agent runs
in the process, nothing is auto-instrumented, and telemetry is constructed by
the platform from a closed vocabulary.** What can be emitted is the vocabulary,
so the answer to "could a URL, a username or a message body reach the backend?"
is structural rather than a matter of configuration.

**This replaces the previous integration.** Upgrading is enough to inherit it;
there is nothing to re-scrub and no vendor-agent settings to review.

- **What is sent**, and nothing else can be: per-API-method call counts,
  duration histograms and error counts, labelled only with an API method id (a
  registered identifier from the platform's own method registry), a status class
  (`2xx`/`3xx`/`4xx`/`5xx`) and an error code from the API's documented error id
  list; plus the service name, service version, the machine hostname and a
  worker index. Server-side faults additionally carry a hard-coded message
  chosen by error code and a stack trace rebuilt from repository-relative
  frames.
- **What cannot be sent**: request URLs, query and route parameters, request and
  response bodies, headers of any kind, usernames, stream and event identifiers,
  log records, and error *messages*. None has a representation in the emitted
  schema. Error messages are excluded deliberately and permanently: they
  routinely interpolate file paths and client input, so the code travels and the
  message stays in your own logs.
- **Error reports are aggregated and time-coarsened.** Reports are grouped by
  fault with a count and stamped at the reporting interval, not at the instant
  of failure. A precise timestamp is a re-identification handle: "this method
  failed at 14:32:07.123" singles out one action to anyone holding a second
  timestamped signal, your own audit log included. The deliberate cost is that
  sub-interval ordering and exact error times are not available from telemetry.
- **The instance identifier is the machine hostname**, never derived from your
  service URL or DNS domain. In DNS-based deployments user-facing hosts are
  `<username>.<domain>`, so a URL-derived hostname would have been one config
  change away from attaching a username to every datapoint.
- **Outbound host names are gone.** The previous integration could not stop the
  agent reporting the destination host of outbound calls, which for webhooks is
  an endpoint the operator chose and may itself identify. Nothing observes
  outbound calls now, so this disappears.
- **Transport is OTLP over HTTP**, so the destination is a URL plus whatever
  auth header the backend expects. New Relic, Grafana, Datadog, Honeycomb,
  Elastic and a self-hosted OpenTelemetry Collector all ingest it. Pointing at a
  collector inside your own infrastructure keeps telemetry within your trust
  boundary entirely.
- **Configuration commands changed** (`bin/observability.js`): `set-endpoint
  <url>`, `set-header <name> <value>`, `clear-headers` and `set-interval
  <seconds>` replace the vendor-specific `newrelic set-license-key` and
  `newrelic set-high-security`, and `enable` no longer takes a provider
  argument. Headers carry the backend credential and are stored AES-256-GCM
  encrypted at rest; `show` never echoes them. `set-endpoint` accepts plain
  `http://` to a host-local collector (loopback, RFC1918 or link-local) and
  refuses cleartext to any routable address; the emitter applies the same rule
  at startup, so the constraint holds however the endpoint was configured.
- **`set-interval` is a privacy control**, not just a tuning knob: it sets the
  granularity at which activity is observable and is the only lever on the
  low-traffic residual noted below. Default 300s, clamped to 60-3600.
- **Honest limit**: the emitted content is anonymous by construction, but on a
  very low-traffic instance "one error in this interval" can still correlate to
  the only active user. That is a property of traffic volume rather than of the
  schema, and widening the reporting interval reduces it. We state it rather
  than claim an unqualified guarantee.

### Multiple emails per account (beta)

An account can now hold more than one email address, each with its own
verification state, while the singular `email` field stays authoritative as the
primary. **This feature is beta** — the surface may still change.

- `GET /:username/account` returns an `emails` array alongside the legacy
  `email` scalar: `[{ value, primary, status: 'pending'|'verified', verifiedAt,
  verificationMethod }]`. Accounts that never used the feature report their
  single primary as one verified entry. `verificationMethod` records how an
  address reached its status: `'email-link'` (the holder clicked a mailed
  token) and `'operator'` are proved ownership; `'registration'` (the founding
  email) and `'legacy'` (set via the singular `email` field) are asserted but
  not proved. A `verified` status alone therefore does not imply proven
  ownership: check `verificationMethod` for that.
- `PUT /:username/account` accepts an `emails` operations object, applied in the
  order add, setPrimary, remove, resend:
  `{ emails: { add?: [value], remove?: [value], setPrimary?: value, resend?: [value] } }`.
  – `add` reserves the address (409 `item-already-exists` if another account
    holds it), records it as `pending`, and mails a verification link.
  – `remove` refuses the primary; releases the address and drops it.
  – `setPrimary` refuses unless the target is already `verified`, then swaps the
    primary (the old primary stays as a verified secondary).
  – `resend` re-sends the verification mail for a pending address, subject to a
    cooldown; each send rotates the token so older links stop working.
- `POST /:username/account/verify-email` — public (the token in the body is the
  credential, mailed to the address). A valid token marks that address
  `verified`; unknown, expired and already-used tokens all return the same
  `invalid-access-token` error. The token is a one-time secret bound to the
  account and address; the server stores only its hash.
- Addresses resolve to the account for registration/routing whether primary or
  secondary; password reset still mails the primary only (unchanged).
- Existing accounts need no migration: the primary is synthesized from the
  singular `email` field until the container is first written, so `account.get`
  returns the same result before and after the container is populated.
- Config: `account.maxEmails` (default 5, hard cap 20),
  `account.emailVerification.tokenMaxAgeMs` (default 24h),
  `account.emailVerification.resendCooldownMs` (default 5 min),
  `services.email.enabled.verifyEmail` + `services.email.verifyEmailTemplate`,
  and `auth.emailVerificationPageURL` (required when the verification mail is
  enabled).

### Fixed — the OTLP endpoint guard blocked the collector layout it recommends

Reported as [#119](https://github.com/pryv/open-pryv.io/issues/119). Pointing
telemetry at a self-hosted collector is the way to keep it out of a third
party's hands, but `set-endpoint` only accepted plain `http://` for exactly
`localhost` or `127.0.0.1`. In a containerised deployment the collector is a
separate container, so the core reaches it on the bridge gateway (for instance
`172.17.0.1:4318`), which the check treated as remote and refused. The
recommended architecture therefore required a certificate for a hop that never
leaves the machine.

Cleartext is now decided by whether the destination is reachable from off the
network: loopback, RFC1918 private space and link-local (plus the IPv6
equivalents) are accepted, anything routable still requires `https:`.

The same report noted that the check lived only in the CLI, so an operator
writing the value straight into PlatformDB, or exporting `PRYV_OBS_ENDPOINT`,
got plaintext telemetry with nothing to stop it. The rule now belongs to the
emitter: startup refuses a cleartext remote endpoint and reports why, leaving
telemetry off rather than putting a credentialed payload on the wire. If you
configured such an endpoint by one of those paths, it will stop activating.

### Fixed — a method disabled by the operator no longer blames the licence

`451 unavailable-method` always answered "API method unavailable in current
version. This method is only available in the commercial license.", whatever the
caller's actual reason: the error builder accepted an explanatory message and
discarded it. A method can be unavailable for reasons unrelated to licensing,
such as an operator turning an optional feature off, and the licence text sent
readers chasing the wrong thing. The caller's message now reaches the response;
the licence wording remains the default where no message is given. Calling a
shared-secrets endpoint on a platform with `sharedSecrets.enabled: false` now
answers "Shared secrets are disabled on this platform."

### Shared secrets: hand a secret to a third party by one-time key

Passing a secret to a third party — typically an apiEndpoint carrying an access
token — has meant putting it in a URL, where it survives in browser history,
referrer headers and server access logs. A shared secret stores the payload on
the account and hands over a random key that can be redeemed exactly once.

- `POST /:username/shared-secrets` — create. Requires `ttl` (seconds) and a
  `title`, an `onConsumed.message` (shown once the secret is spent) with an
  optional http(s) `returnUrl`, and the `secret` itself (any JSON, capped by
  `sharedSecrets.maxSizeBytes`). Returns the key exactly once; the server keeps
  only its SHA-256, so the key cannot be recovered later, by anyone.
- `POST /:username/shared-secrets/retrieve` — redeem. Takes no token: the key
  is the credential, since the third party has nothing else yet. Succeeds once;
  every later attempt returns the creator's message and `returnUrl`. The key
  travels in the request body, never the URL.
- `POST /:username/shared-secrets/status` — inspect without consuming
  (creating access or personal token).
- Optional `signature` binds redemption to a proof: `secret` compares a
  passphrase, `hmac-sha256` verifies HMAC(verifier, key material) computed by
  the client, so the verifier secret never reaches the server. A wrong proof
  burns the secret; a missing one does not, so a client can prompt and retry.
- Items live as events under `:_shared-secrets:<accessId>`, readable only by
  the access that created them (personal tokens see everything, as usual) and
  excluded from wildcard `events.get` — they answer only when their stream is
  named explicitly. They cannot be created, modified or moved through the
  events API; deleting a pending one discards it, deleting a consumed or
  discarded one purges the record outright (the erasure path — the payload is
  long gone), and the payload plus any signature passphrase are scrubbed as soon
  as the item stops being pending. `POST /shared-secrets/status` reports an item
  whose TTL has passed as expired, not pending.
- An access can be barred from minting them with the `secretSharing` feature
  permission (`{ feature: 'secretSharing', setting: 'forbidden' }`, default
  allowed), which is inherited by any access it creates.
- Config: `sharedSecrets.enabled` (default `true`), `maxSizeBytes` (4096),
  `maxTtl` (30 days). Read per request, so an operator toggle takes effect
  without a restart.

### OAuth2: DPoP — sender-constrained tokens (RFC 9449) (beta)

An OAuth2 client can now bind its tokens to a key pair it holds, so a stolen
bearer token alone is useless: every API call must also carry a `DPoP` proof —
a short-lived JWS over the request method and URI, signed with the bound key.
Opt-in per session and fully backward compatible — a client that sends no
`DPoP` header gets plain bearer tokens exactly as before.

- Binding happens at the token endpoint: a valid proof on the code exchange
  yields `token_type: DPoP`, and every refresh must prove the **same** key —
  a rotation attempted under a different key burns the refresh chain.
- Proofs are single-use: the `jti` is spent atomically cluster-wide, so a
  captured proof cannot be replayed, not even concurrently on two cores.
- Enforcement sits in the shared access-validation path, so it covers REST,
  batch calls, socket.io and HF series alike, fail-closed: a DPoP-bound access
  arriving without a valid proof is rejected with `403` and a
  `WWW-Authenticate: DPoP` challenge. The attachment `readToken` (previews,
  file downloads, drag-and-drop) stays exempt — it is scoped to file reads and
  cannot be upgraded into an API credential.
- `accesses.create` / `accesses.update` refuse to forge or silently drop a
  binding, and `.well-known` discovery advertises
  `dpop_signing_alg_values_supported` (ES256).
- A binding mismatch at the token endpoint emits an `oauth.token.dpop_mismatch`
  audit event.
- Config: `oauth.dpop.clockSkewSeconds` (default `120`) — accepted proof-age
  window around the server clock.
- ⚠️ Deployment requirement: proofs bind to the **client-facing** URI, which
  the server reconstructs from `X-Forwarded-Host` / `X-Forwarded-Proto`. A
  deployment accepting DPoP must sit behind a reverse proxy that overwrites
  (never appends to) these headers — see the note in `default-config.yml`.

Client support ships in the `pryv` JS library 3.10.0 (`SignedConnection`,
`OAuth2Client` with `dpop: true`).

### OAuth2: operator key-revocation (`revoke-key`) + key inventory (beta)

When a client's key is compromised, the operator can now kill everything bound
to it, cluster-wide, with one command: `bin/oauth-client.js revoke-key <jkt>
--yes` (where `<jkt>` is the RFC 7638 key thumbprint) writes a platform-wide
tombstone. Revocation is by key **presence**, not epoch: any token bound to the
key dies — including refresh rotations attempted after the revoke — and the
token endpoint refuses to mint or rotate for it. Each core re-reads the revoked
set within `oauth.dpop.keyRevokeCheckSeconds` (default `30`), so live tokens
are cut within that window without any cross-core bus. Rejections use the same
uniform DPoP `403` as a binding failure, so the endpoint leaks no
revoked-vs-not signal. `unrevoke-key` restores; `list-revoked-keys` and
`list-keys [<clientId>]` inspect — the latter joins an advisory per-client
inventory of keys seen at token issuance, so an operator can tell what a
revocation will hit before running it.

### OAuth2: client revocation now reaches live tokens cluster-wide (beta)

`bin/oauth-client.js revoke <clientId>` used to stop new grants while already-
issued access tokens lived out their TTL. Revoking a client now also writes a
platform-wide tombstone carrying the revocation moment; every core rejects
accesses minted before it at validation time, within
`oauth.clientRevokeCheckSeconds` (default `30`). Long-lived transports are
covered too: open socket.io connections are re-validated on a sweep and dropped
when their client is revoked, and the HF series token cache is capped so a
revocation cannot outlive it. The revocation is a token **epoch**: re-registering
the same `client_id` works and its freshly-minted tokens are honoured, but the
tombstone stays, so sessions from before the revoke can never be resurrected.

### OAuth2: `private_key_jwt` client authentication (RFC 7521/7523) (beta)

A confidential client can now authenticate at the token endpoint with a signed
JWT instead of a shared secret — no `client_secret` to distribute, store, or
rotate. Register the client's **public** JWK Set
(`bin/oauth-client.js create|update … --jwks-file <path>` or
`--jwks-json <json>`; EC P-256 / ES256 keys only, and any key carrying private
material is rejected outright), then send
`client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`
+ `client_assertion` on any grant (authorization code, refresh,
client_credentials). The assertion must be ES256-signed by a registered key,
with `iss` = `sub` = `client_id`, `aud` naming the issuer or token-endpoint
URL, `exp` at most 5 minutes out, and a single-use `jti` (replays are rejected
atomically, cluster-wide). Verification failures are answered uniformly, so
the endpoint leaks nothing about why. A client may hold both a secret and a
JWKS; a presented assertion takes precedence and is fully verified. Discovery
now advertises `private_key_jwt` and
`token_endpoint_auth_signing_alg_values_supported: ["ES256"]`. `show` prints
per-key RFC 7638 thumbprints rather than key material.

### OAuth2: an abandoned authorization code no longer leaves its access alive

The access behind an OAuth2 grant is minted when the user accepts, and delivered
at the `/token` exchange. If that exchange never succeeds — the code expires
unexchanged, or the exchange fails after the code is consumed (wrong PKCE
verifier, client-auth failure, DPoP binding failure) — the pre-minted access
used to linger until its own TTL (≤1h). It is now revoked proactively: a failed
exchange revokes it on the spot, and a platform sweep catches expired
unexchanged codes. Best-effort by design — if a revoke attempt fails, the access
still dies by its own TTL, so the previous behavior is the worst case. The
durable consent record (the data-grant) is never touched: only the ephemeral
session credential dies.

Two supporting API-visible changes:
- Session accesses now carry an explicit `{ feature: 'selfRevoke', setting:
  'allowed' }` permission, overriding any `selfRevoke: forbidden` inherited
  from the consent offer. The offer's restriction binds the durable data-grant
  (which keeps it verbatim), not the ephemeral session credential — a client
  may always revoke its own token (RFC 7009), and the server itself relies on
  that to delete orphans.
- `accesses.create` now accepts `setting: 'allowed'` on feature permissions —
  the explicit form of the default (absence has always meant allowed).

### Fixed — a CMC back-channel handshake could be dropped, silently and permanently

`2.0.0-rc.10` began stamping the requester's app-code on the data-grant minted at
acceptance. That activated a guard in the accepter-side back-channel handler
which rejected the delivery whenever the app-code on the grant differed from the
one on the delivery — and the two sides derive that value independently, the
sender falling back to the literal `unknown` when it cannot resolve its own
request scope. A mismatch discarded the only candidate, so the handshake never
completed, `backChannelApiEndpoint` stayed null, and **every subsequent
consent-revocation on that relationship was undeliverable, with nothing logged
and no way to recover short of a fresh request/accept cycle.**

The app-code is now a disambiguator and never a rejector: it selects between
several candidate grants but can no longer eliminate the only one. Relationships
established before this release are unaffected in their selection — the ordering
for every previously-succeeding case is unchanged.

Affects `2.0.0-rc.10` and `2.0.0-rc.11`. Relationships whose handshake was
already dropped do **not** heal on upgrade: nothing re-drives the delivery, so
each affected relationship needs a fresh request → accept.

### Fixed — several relationships with one counterparty under one app

Two concurrent relationships with the same counterparty under the same app-code
were not told apart. The app-code derives from the app scope rather than the
per-request scope, and every resolution site keyed on it, so the newest
relationship was the one they all agreed on: the second handshake's back-channel
overwrote the first relationship's stream pointers, deliveries on the older
relationship were routed to the newer one's streams, and a consent-revocation on
it could not reach the counterparty at all.

Relationships are now keyed on their per-request scope stream (e.g.
`:_cmc:apps:my-app:study-a`) — the one identifier both accounts already share,
since each side anchors its chat and collector streams under it. The inbound
back-channel matcher and every outbound selector resolve through a single shared
function, so which grant serves a relationship cannot be answered two different
ways.

Accepting a relationship also used to name the requester-side back-channel access
per (app, counterparty), so a second acceptance updated the first relationship's
access in place. Names are now qualified by scope, and an existing access is
matched by scope rather than by name — so re-delivery still updates in place
while a genuinely new relationship gets its own.

Backward compatible: grants minted before this release carry no scope field, but
one is derived from the access's own channel permissions; where even that is
absent, resolution falls back to the previous app-code behaviour. No migration is
required, and single-relationship deployments are unaffected.

Relationships whose back-channel was already lost still do not heal on upgrade —
nothing re-drives a delivery that was dropped — so each needs a fresh
request → accept. Deliveries on such a relationship now fail visibly instead of
being silently misrouted.

## 2.0.0-rc.11 — 2026-07-21

### OAuth2: refresh-token reuse detection (chain revoke)

Replaying an already-rotated refresh token — the signature of a stolen token
chain — now revokes the whole chain rather than merely rejecting the call. Each
rotation is shadowed by a short-lived consumed-marker (no credentials stored),
which distinguishes genuine reuse from a token that simply expired or never
existed. A benign double-submit inside a grace window
(`oauth:refreshReuseGraceSeconds`, default 10s) is tolerated without revoking.
Beyond it, the chain is revoked: the durable data-grant and all live OAuth
session accesses for that (user, client) pair — plus their descendants — are
soft-deleted, dependent webhooks are cascaded, the access cache is invalidated
cluster-wide, and a `consent/revoke-cmc` is delivered to the counterparty on a
best-effort basis. The error response is byte-identical whether reuse was
detected or not, so the endpoint cannot be used as an oracle.

### OAuth2: `oauth.*` events reach the audit trail

The nine `oauth.*` audit events are now emitted into the audit subsystem instead
of a no-op stub, gated on `audit:active`. Five user-scoped events
(including the new `oauth.token.reuse_detected`) persist to the user's audit
storage and are readable through the usual `:_audit:*` streams; four user-less
events (`consent.shown`, `consent.refused`, `code.reused`,
`token.issued.client_credentials`) go to syslog only, since they have no user to
attribute. Audit emission never fails a token grant — a backend hiccup is logged,
not propagated.

### Fixed — audit input validation was silently dead

`eventForUser`'s validation could never reject anything: the validators return a
diagnostic *string* on failure, which the guard treated as success. The guard now
trips on any non-`true` result, user-less events are validated against the event
(not the user id), and the real `audit-log/*` type family is accepted — the
previous rule would have rejected every framework event the moment the guard
started working.

### Docs corrected — CMC revoke was never a "dual delete"

`INTERNALS.md` and the CMC implementers guide described revocation as a
server-orchestrated dual delete in which the peer's plugin deletes its half. That
has never been implemented: a revoke tears down only the accesses on the account
where the trigger was written, and the forwarded `consent/revoke-cmc` is
classified as peer-delivered, so the receiving side runs no teardown handler and
its access survives. The docs now state this plainly and instruct integrators to
delete their own half when they observe a revoke arrival. **Revocation is
therefore advisory in the trigger-writer → peer direction**; the enforcing
direction is the local one (an accepter revoking destroys the data-grant on their
own account, which is what cuts the requester's read). Server-side teardown on
the receiving side is planned.

**Correction to the 2.0.0-rc.10 notes below:** they state that the forwarded
revoke's `offerEventId` lets the counterparty "correlate the revocation with the
originating invite". That is wrong — `offerEventId` is the id of the plugin's
internal offer *copy*, not the `inviteEventId` a client holds, and the forwarded
`accessId` is the sender's own id, which the receiver never sees. Carrying a
genuinely matchable identifier is still outstanding (#109).

## 2.0.0-rc.10 — 2026-07-21

### CMC: revocation reaches the counterparty whatever path performs it

Deleting a CMC relationship access with a plain `accesses.delete` (e.g. from a
generic "connected apps" screen) now delivers the same `consent/revoke-cmc` to
the counterparty's `:_cmc:inbox` as the CMC revoke helpers do — consent
withdrawal is observable on the other side regardless of how it was performed
(#109). The forwarded event always carries `content.accessId` (previously
missing, which made the receiving side reject the delivery as schema-invalid),
plus `appCode` / `offerEventId` / `acceptEventId` when resolvable, so the
counterparty can correlate the revocation with the originating invite.

`consent/revoke-cmc` triggers now honour `content.accessId` as the
authoritative selector of the relationship to revoke (the client helpers
already send it): with several relationships to the same counterparty, the
previous (username, host) matching could tear down the wrong one, and triggers
written to a plain app-scope stream (the helpers' default placement) could not
resolve the counterparty at all. A revoke whose `accessId` no longer resolves
fails cleanly (`cmc-revoke-counterparty-access-not-found`) instead of falling
back to a different relationship — so a duplicate revoke after a raw delete
never produces a second inbox event on the peer side.

Data-grant accesses minted at acceptance now carry `clientData.cmc.appCode`
(the requester's app-code), matching what the requester-side back-channel
access has always stored.

The never-functional pre-acceptance revoke branch (`content.capabilityUrl` on
a `consent/revoke-cmc` trigger) was removed: no client emits it — cancelling
an open invite is `consent/invalidate-link-cmc`, declining one is
`consent/refuse-cmc` — and the capability access could not have delivered the
notification anyway. Such a trigger now simply fails with
`cmc-revoke-counterparty-access-not-found`.

### CMC: the `:_cmc:*` namespace now materialises on reads too

An account's reserved CMC streams (`:_cmc:`, `:_cmc:inbox`, `:_cmc:apps`, …)
are created lazily, on the account's first CMC operation. That trigger covered
writes only, so a consumer whose **first** CMC action was a read — typically an
inbox watcher calling `events.get {streams: [':_cmc:inbox']}` — got
`unknown-referenced-resource` on every poll and could never bootstrap:
the read that needed the streams was also the thing that refused to create
them (#111). Reads that reference a `:_cmc:*` stream (plain ids, `{streamId}`
objects, or `{any|all|not}` logical queries) now provision the namespace like
writes do, and so does minting an access carrying an `:_cmc:apps:<app>`
permission (grant-first flows). No configuration is required — the namespace is
never something a deployment has to register.

Because this puts provisioning on a polling path, repeat calls are guarded: a
per-process memo of already-provisioned accounts short-circuits, and on a memo
miss a single stream read decides whether anything needs creating.

### CMC: scope edits made with plain `accesses.update` now reach the counterparty

The same any-path principle applies to scope changes: editing a CMC
relationship access directly with `accesses.update` (no CMC trigger event)
now delivers the `consent/scope-update-cmc` notification to the
counterparty's collectors stream, like the helper flow does. The post-hook
previously targeted the counterparty's `:_cmc:inbox`, which only admits
lifecycle events — the delivery was silently rejected there, so peers never
learned of raw scope edits. The peer endpoint resolution also gained the
same `backChannelApiEndpoint` fallback as the revocation paths.

## 2.0.0-rc.9 — 2026-07-18

### CMC: request a delegable (`app`) data-grant

A `consent/request-cmc` offer may now carry `request.accessType: "app"`
(default `"shared"`). When set, the accepted **data-grant** is minted as a Pryv
`app` access instead of `shared`, so the approved requester can
`accesses.create` scoped, individually-named **sub-accesses** (permissions ⊆ the
grant) — the least-privilege re-delegation pattern with per-actor audit
attribution. `shared` grants (the default) cannot call `accesses.*`; nothing
changes for existing offers or for the OAuth2 flow (whose data-grants stay
`shared`). Any other `accessType` is rejected (`cmc-offer-invalid-access-type`).

## 2.0.0-rc.8 — 2026-07-17

### Fixed — api-server no longer crash-loops on production (`--omit=dev`) builds

`components/api-server/src/routes/oauth2.ts` did a top-level `require('cuid')`,
but `cuid` is a `devDependency` (the codebase uses `@paralleldrive/cuid2`). A
production image built with `npm install --omit=dev` prunes `cuid`, so the
`require` threw at module load and crash-looped every api worker (the core never
served). Switched to the production `@paralleldrive/cuid2`. **rc.7 is dead on
arrival — operators must use rc.8.** (#106)

## 2.0.0-rc.7 — 2026-07-17

### OAuth2 authorization-code flow (server-side)

Pryv can now act as an **OAuth2 authorization server** (RFC 6749 + PKCE / RFC 7636).
Third-party applications obtain access tokens through the standard authorization-code
redirect flow instead of the Pryv-native access-request polling flow (both flows remain
supported). New endpoints: `GET /.well-known/oauth-authorization-server` (RFC 8414
discovery), `GET /oauth2/authorize`, `POST /oauth2/token` (authorization_code,
refresh_token, client_credentials grants). The token response carries a Pryv
`apiEndpoint` extension so multi-core clients build a working connection; vanilla RFC
6749 clients that call the wrong core receive `421` with the correct `coreUrl`.
`Authorization: Bearer <token>` is accepted alongside the bare-token and Basic forms.
Application accounts are registered out-of-band by the operator (`bin/oauth-client.js`;
curated registration only). Short-TTL access tokens plus rotating refresh tokens; nine
`oauth.*` audit event types. Configured under the `oauth:` block (disabled by default).
See `docs/oauth2.md`.

**Granular consent-offer scopes.** There are no coarse wildcard scopes: the `scope`
parameter carries exactly one consent-offer reference (`cmc:<offer-name>`), resolved
through the client registration to an open-link `consent/request-cmc` offer published
by the app's account. The offer's permission set covers the full `accesses.create`
grammar (per-stream levels AND feature permissions such as `selfRevoke`); the consent
screen lets the user untick individual permissions and the minted session access
carries exactly the kept subset. The durable consent record is a cross-account
data-grant access on the user's account: revoking it invalidates the refresh chain
(`invalid_grant`), and narrowing it propagates to the next refreshed access — widening
always requires a fresh authorization. `client_credentials` treats scope tokens as
opaque and always serves the app's own account. Consent event-type schemas
(`consent/*-cmc`) accept the full permission grammar accordingly, and accept triggers
support an optional `grantedPermissions` consent-downgrade subset.

## 2.0.0-rc.6 — 2026-07-11

### Access aliases (`randomAlias`) — de-identifying endpoints

`accesses.create` accepts an optional `randomAlias: true`. When set, the new
access is issued a platform-unique, routable alias (`r-` followed by 8
characters) that replaces the username everywhere the access is addressed: the
returned `apiEndpoint`, and `access-info` (`user.username` reports the alias).
The real username never appears for that access, so accesses handed to
different parties cannot be cross-matched back to one account. The alias routes
to the user exactly like the username (including across cores) and is released
when the access is deleted. The resolved value is returned as the access's
`alias` property.

### Changeable username (`account.changeUsername`)

A new personal-token endpoint `POST /account/change-username` lets a user choose
a new username. Accesses already issued under the previous username keep
working — the old name is kept as a routable alias — and `access-info` for those
accesses reports the new (current) username. The number of changes is capped by
the operator (default 2); `GET /account/username-changes` returns how many
changes have been used, the limit, and how many remain.

### CMC: accept no longer fails permanently on data-grant access-name collision (#105)

Accepting a CMC invite with an `accessName` already used by an existing access
(typical for apps passing a fixed app name on every accept) used to fail
permanently with the raw database duplicate-key message, and the internal
retry loop kept re-attempting an accept that could never succeed. The handler
now retries once with a deterministic per-accept suffix (`<name> (<8 chars of
the accept event id>)`), so distinct accepts never fight over one name. A
re-dispatch of the same accept (after a delivery failure) reuses its own prior
data-grant instead of colliding with it. If the uniquified name still
collides, the accept fails fast with the new typed, non-retryable error id
`cmc-handler-data-grant-name-conflict` — no raw database text is echoed.

### Mail-delivery failures no longer leak internal detail in 500 errors (#104)

When a transactional email (password reset, welcome) fails to send, the API
previously returned a `500` whose message included the configured mail-service
URL and the raw upstream HTTP status or transport error — visible to
unauthenticated callers of `account.requestPasswordReset`. The client-facing
message is now a generic "Sending email failed. Please try again later or
contact support."; the full diagnostic (URL, upstream status/error, SMTP
transport failures) is logged server-side instead.

## 2.0.0-rc.5 — 2026-06-25

### On-demand encrypted backups (`bin/backup.js`)

The full-platform backup tool can now **encrypt its output on demand** so that
plaintext PHI/PII never touches the destination disk — the bytes written to the
backup media are ciphertext only. Encryption is **opt-in**: without the flags
below, backups behave exactly as before (plaintext JSONL, same filenames).

Two key models:

- **Recipient public key (recommended)** — `--recipient-pubkey <pem>`. A fresh
  random data key encrypts the backup and is itself wrapped with the recipient's
  RSA public key (RSA-OAEP, SHA-256). The backup-producing host holds **no secret
  that can decrypt its own output**; only the holder of the matching private key
  can restore (`--private-key <pem>`, plus `--private-key-passphrase` if the key
  is protected).
- **Passphrase** — `--encrypt-passphrase <s>` (or the `PRYV_BACKUP_PASSPHRASE`
  env var, which keeps the secret out of the process list). The data key is
  scrypt-derived from the passphrase. Simpler, but the operator can decrypt its
  own backups. Restore with `--decrypt-passphrase <s>` / `PRYV_BACKUP_PASSPHRASE`.

Format: each file is encrypted independently (streaming AES-256-GCM in
authenticated chunks; a per-file subkey is HKDF-derived from a random salt), so
chunking, `--incremental`, `--no-compress` and single-`--user` restore all keep
working. A small cleartext `encryption.json` at the backup root records the key
model and the wrapped data key — crypto headers only, never user data;
`manifest.json` and every per-user file (including the user manifest and
attachments) are encrypted. Restore auto-detects an encrypted backup from that
file.

Disaster-recovery note: **a lost key (or passphrase) makes the backup
unrecoverable** — that is the point of the feature. For an `--incremental` run
over an already-encrypted backup, supply the matching secret so the tool can read
the previous manifest.

### Optional encryption-at-rest image variant

A new published image variant `pryvio/open-pryv.io-encrypted` adds optional
encryption at rest for the data directories (events, attachments, series, audit,
platform DB). It layers the `container-encrypted-volume` facility onto the stock
image and mounts an encrypted volume inside the container on boot. The base
`pryvio/open-pryv.io` image is unchanged, and the variant is off by default
(`CEV_ENABLED=false`) so it boots identically until opted in. Pluggable backends
(LUKS / gocryptfs) and key providers (env / file / exec / clevis / aws-kms). See
the "Encryption at rest" section of `INSTALL.md`.

### `/service/info` can advertise adapters

`/service/info` may now carry an optional `adapters` array — a list of adapter
base URLs. Adapters are transient converters between Pryv and an external
standard (for example iCalendar). Each URL serves the adapter's web UI and a
`manifest.json` describing its name, type, version and capabilities; clients
fetch `<url>/manifest.json` for the details. `{username}` templating is
supported, as for the `api` field. Fully additive — the field is absent unless
configured.

### BREAKING — CMC trigger writes that mint or widen accesses now require a personal token; revoke is access-permission-gated

Writing `consent/accept-cmc` or `consent/scope-update-cmc` to a `:_cmc:apps:*`
stream now requires the calling access to be **personal**. These two trigger
types mint (`accept`) or widen (`scope-update`) data-grant accesses on the
user's account; requiring a personal token enforces user-presence at the
moment the action is recorded — closing a scope-escalation surface where an
app token with narrow `:_cmc:apps:*` write permission could trigger creation
of a much broader `shared` data-grant access derived from a colluding
requester's offer.

**Revoke uses the standard access-permission gate, not a token-class check.**
`consent/revoke-cmc` is a contraction (deletion), not an escalation — the
access being deleted bounds the impact. The `handleRevoke` orchestrator now
runs `triggerAccess.canDeleteAccess(target)` (the same primitive
`accesses.delete` uses) before deleting each access in the counterparty pair.
This honours the `selfRevoke` feature permission on the target accesses, so:

- a personal token can always revoke (covers everything);
- a relationship's data-grant access can be used by its holder to **self-revoke** the relationship (default `selfRevoke: allow`), without bouncing through `app-web-auth3` — the natural Pryv access-management model;
- an app token that **created** the access can revoke it;
- everything else is rejected with `error.data.id === "cmc-revoke-forbidden"`.

Operators who set `selfRevoke: forbidden` on a counterparty access at mint
time block the self-revoke path explicitly — the existing feature-permission
contract carries over unchanged.

- **Wire-level rejection (accept + scope-update):** non-personal tokens receive
  `HTTP 400 invalid-operation` with
  `error.data.id = "cmc-accept-requires-personal-token"` and
  `error.data.eventType = "<the rejected event type>"`.
- **Wire-level rejection (revoke):** `HTTP 400 invalid-operation` with
  `error.data.id = "cmc-revoke-forbidden"` returned by the orchestrator (the
  trigger event is persisted with `content.status = "failed"` +
  `content.failure.reason = "cmc-revoke-forbidden"`).
- **Un-gated trigger types** are unchanged: `consent/request-cmc`,
  `consent/refuse-cmc`, `consent/invalidate-link-cmc`,
  `consent/scope-request-cmc`, and the chat / system / notification families
  continue to accept any token class with the appropriate stream-write
  permission.
- **Plugin-managed access exemption (accept + scope-update):** the gate passes
  through cross-platform protocol deliveries — capability accesses
  (`clientData.cmc.kind === "capability"`) and counterparty data-grant accesses
  (`clientData.cmc.role === "counterparty"`). The cross-user handshake is
  unaffected.
- **Defense-in-depth chain checks inside handlers** — closing the long-standing
  bypass where `mall.accesses.*` calls skipped what the api-server's routes
  enforce in `applyPrerequisitesFor{Creation,Update}`:
  - `handleAccept` runs `triggerAccess.canCreateAccess(dataGrantPayload)` before
    `mall.accesses.create`.
  - `handleSystemScopeUpdate` runs `triggerAccess.canUpdateAccess(target)` +
    `triggerAccess.canCreateAccess({permissions: mergedPerms, type: 'shared'})`
    before `mall.accesses.update`.
  - `handleRevoke` runs `triggerAccess.canDeleteAccess(target)` (see revoke
    behaviour above) before each `mall.accesses.delete`.

**Upgrade path for apps without a personal token** — adopt the new
`@pryv/cmc.requestAccept` / `requestScopeUpdate` helpers (lib-js ≥ next
minor), which open `app-web-auth3` (≥ next minor) so the user authenticates,
the personal token writes the trigger, and the data-grant apiEndpoint is
returned to the app via popup `postMessage` or `returnUrl` redirect. **No
`requestRevoke` is needed** — apps holding the relationship access can
self-revoke directly via `cmc.revokeAcceptance(...)` / `cmc.revokeRelationship(...)`
without bouncing through the auth pages.

## 2.0.0-rc.4 — 2026-06-18

### Multi-core: non-voter join by default

This release hardens multi-core operations: cores now join the cluster as **non-voters by default**, so adding a core can no longer take an existing core's control plane offline (see CHANGELOG-v2-back.md for the full description and the new `--bootstrap-as-voter` / `bin/bootstrap.js promote-core` operator surface).

(On-demand encrypted backups were listed here until 2026-10; they first shipped in 2.0.0-rc.5 and are described there.)

## 2.0.0-rc.3 — 2026-06-17

### Scoped notifications — filter socket.io + webhook delivery by named scopes

Real-time change notifications can now be filtered to **named scopes** instead of
the coarse "something changed" signal. Each scope is an `events.get`-shaped query
of one resource `kind` (`events` — default, `streams`, or `accesses`). The
delivery carries only the **matched scope key names** — never an id or content.
Fully additive: existing socket clients and webhooks behave exactly as before.

- **Socket.io:** a connection registers scopes over the socket with
  `subscribe({ key, kind, query })` / `unsubscribe({ key | keys | all })` /
  `getSubscriptions`. Matching changes arrive as a single
  `notificationsChanged({ keys: [...] })`. A connection that has registered at
  least one scope receives only `notificationsChanged` (it opted out of the legacy
  `eventsChanged` / `streamsChanged` / `accessesChanged` broadcast); connections
  with no scopes are unchanged.
- **Webhooks:** `webhooks.create` / `webhooks.update` accept an optional `scopes`
  map (`{ <key>: { kind, query } }`); `webhooks.get` / `getOne` return it. A scoped
  webhook fires only when a change matches one of its scopes, delivering the
  matched keys in `messages`. A webhook with no `scopes` keeps firing on every
  change. The webhook POST body shape is unchanged.
- **Query shape:** `events` scopes use the `events.get` filter (`streams` recursive,
  `types`, `content` / `clientData` JSON conditions; optional `state`). `streams`
  scopes watch a stream subtree (a newly-created child of a watched parent matches).
  `accesses` scopes filter by `streams` / `types` / `accessIds` and require a
  **personal** access (account-wide lifecycle, not per-stream data).
- **Security:** every scope is bound at registration to what the token can read
  (the same permission + recursive stream-expansion `events.get` performs); an
  unreadable stream is rejected. When an access is later **narrowed**, its out-of-
  permission scopes are pruned; when an access is **revoked/deleted**, its socket
  connections are dropped.
- **Storage:** PostgreSQL adds a `webhooks.scopes` JSONB column (migration
  included; existing deployments unaffected until they create a scoped webhook);
  SQLite stores scopes in its existing JSON document column.

### BREAKING: HMAC pseudonymisation of PlatformDB rows is now the default (`platform.piiMode: hashed`)

Every PlatformDB identification + uniqueness row is now stored as a
deterministic HMAC-SHA-256 token derived from a cluster pepper, instead
of cleartext. In multi-region clusters, the rqlite Raft ring carries
opaque tokens for usernames (`user-core/`, `user-indexed/`) + every
`isUnique` system-stream field value (default `email`, in `user-unique/`)
— cleartext never crosses jurisdictions as a side effect of the routing
index. Persistent DNS-record subdomains (`_acme-challenge`, `www`, static
infra records) are operator infrastructure names, NOT user PII, so they
stay cleartext. Usernames used as `<username>.<domain>` DNS names resolve
through the hashed `user-core/` mapping, so that path is covered too.
Lookups still work by-value (the writer derives the same HMAC the reader
queries with); the inverse is infeasible without the cluster pepper.

- Closes pryv/open-pryv.io#80 + pryv/open-pryv.io#97.
- **Upgrade path for existing cleartext deployments**: before booting
  rc.3, either (a) set `platform.piiHmacKey` (base64 32-byte pepper —
  same value on every core in a cluster) in `override-config.yml` and
  run `node bin/platform-pii-migrate.js up` to rehash existing
  PlatformDB rows in place, OR (b) explicitly opt out by setting
  `platform.piiMode: cleartext` in `override-config.yml`. New installs
  get a fresh pepper generated by `bin/init.js` automatically.
- Config block: `platform.piiMode: hashed | cleartext` (default
  `hashed`; `cleartext` is a legacy opt-out for single-region
  deployments) + `platform.piiHmacKey` (base64-encoded 32-byte cluster
  pepper, operator-sync responsibility like `letsEncrypt.atRestKey`).
  Bundle schema bumped to v3 to ship the pepper to joining cores.
- Operator tooling:
  - `bin/platform-pii-migrate.js status | up [--dry-run]` — one-shot
    cleartext → hashed cutover of existing PlatformDB rows. Idempotent
    + restartable.
  - `bin/platform-pii-rotate.js up --old-pepper <BASE64>` — rotate
    the pepper end-to-end on a single core (multi-core: run on each
    core in turn). Re-derives HMACs from the home core's user-account
    storage.
- Email → username recovery in hashed mode:
  - `GET /reg/:email/username` + `GET /reg/:email/uid` resolve the
    cleartext username from the user's **home core**. Any node hashes
    the email to find the home core; if that is a different node it
    answers **307** with the home node's URL (`Location` header + a
    `{ server }` JSON body for clients that do not auto-follow
    redirects). The home node reverse-resolves the HMAC token to the
    cleartext username from its own in-region, non-replicated user
    index — cleartext never crosses jurisdictions. Single-core
    deployments resolve locally with no redirect. Unknown email → 404.
  - `auth.cores` with an `email` query single-core surface returns
    `unknown-resource` rather than try a HMAC username against the
    local users index.
  - `/reg/admin/servers/:server/users` returns `username` fields as
    HMAC tokens (admin tooling that consumes this must recognise the
    hashed shape).
- Legal framing: this is **pseudonymisation** under EDPB / WP29
  Opinion 05/2014 — strengthens GDPR Art.32(1)(a) + Art.5(1)(f)
  evidence and ISO 27001 A.8.11 / A.8.24. It does NOT lift the
  requirement for an Art.46 mechanism (SCCs / BCRs) for cross-border
  replication of HMAC'd PII (Recital 26 still applies). See
  `INSTALL.md § PlatformDB PII hashing (multi-region clusters)` for
  the full operator runbook.

### BREAKING: removed the deprecated `GET /audit/logs` route (`audit.getLogs`)

The legacy audit-logs route has been removed. Audit logs are queried through the **Events API** exactly as documented in the [Audit logs guide](https://pryv.github.io/guides/audit-logs/): call `events.get` with the audit streams in the `streams` parameter — `:_audit:` for everything, `:_audit:access-<access-id>` for a given access, `:_audit:action-<method-id>` for a given action. The same access-scoping rules apply (a personal token sees all audit logs; an app/shared token sees only the access it authorizes, plus any `:_audit:access-*` permissions explicitly granted to it).

- The route had no capability the Events API lacks — it was a thin wrapper over the same audit store. Migration is a one-to-one swap of `GET /audit/logs` for `GET /events?streams[]=:_audit:…`; the returned objects are standard audit events (`audit-log/pryv-api` / `audit-log/pryv-api-error`) rather than the old `auditLogs` envelope.
- No official SDK (lib-js) used the route, so no SDK upgrade is required.

## 2.0.0-rc.2 — 2026-06-12

### PostgreSQL attachment storage (low file volume)

- **`storages.file.engine: postgresql`** — event attachments stored as chunked rows (1 MiB) in an `attachment_files` table in the same PostgreSQL instance as user data; no extra service. Completes the diskless shape without an S3 dependency: combined with `storages.platform.engine: postgresql`, every durable byte lives in PostgreSQL and a single `pg_dump` covers the whole deployment.
- Intended for installations where **low attachment volume** is foreseen — attachment bytes inflate the database, its WAL and every backup; the server logs a warning at boot to that effect. Pick the s3 engine for attachment-heavy deployments.
- **Install wizard** — the attachments question now comes before the platform-storage question and offers `filesystem` / `s3` / `postgresql`; the diskless platform option is only proposed once attachments are off the local disk (it previously could be enabled with filesystem attachments, which is not actually diskless).
- **Fix: missing attachment content returns 404 instead of crashing the worker** — `GET /events/<id>/<fileId>` for an attachment whose content is absent from the store crashed the api-server worker with the s3 engine (and would have with postgresql): the attachment-access middleware didn't catch async rejections, and unlike the filesystem engine those engines reject up front. Now a regular `unknown-resource` (404).

### Client-selectable auth page on access requests (`access.trustedAuthUrls`)

`POST /reg/access` accepts an optional **`authUrl`** body field: apps can request that the sign-in popup open THEIR auth page instead of the platform-wide `access.defaultAuthUrl`. Honored only when the URL matches an operator-configured **`access.trustedAuthUrls`** entry (array of URL prefixes) — the endpoint is unauthenticated, so an open passthrough would be a phishing/redirect vector.

- Matching is strict: same protocol, same host(:port), and the path must equal the entry's path or extend it on a `/` segment boundary (`https://a.com/auth` does not trust `https://a.com/auth-evil`, nor `https://a.com.evil.io`); URLs carrying credentials are rejected.
- An `authUrl` that matches no entry (or any `authUrl` when the list is unset) is **rejected with `400 invalid-parameters`** rather than silently falling back — silent fallback is exactly the integration trap this feature removes.
- The same flow query parameters (`key`, `poll`, `lang`, …) are appended to the client page as to the default one; `GET /reg/access/:key` echoes the resulting `authUrl` unchanged.

### Structured JSON log output (`logs.console.format.json` / `LOG_FORMAT=json`)

Console logs can be emitted as one JSON object per line — `{timestamp, level, name, pid, message, context}` — for log collectors and log-based alerting (`WHERE level = 'error'` matches nothing against the human-readable lines). Enable per-config (`logs.console.format.json: true`) or per-run (`LOG_FORMAT=json` env, no config change). Sensitive-value masking (tokens, passwords) applies unchanged; the default human-readable format is untouched.

### Fix: full-platform backup export (`bin/backup.js`) on both engines

- **PostgreSQL:** the per-user events export forwarded the raw driver result object instead of the row array, crashing every full-platform backup on the first user with `Backup export shape mismatch … from "events"`. Events now export as canonical event objects (the exact shape the restore path consumes).
- **SQLite:** backups silently contained **zero events** and restores dropped them (the engine had no events export and a no-op import) — both now wired to the live per-user events store; `--restore` round-trips events on both engines.
- The post-restore `--verify` integrity pass read events the same broken ways (crash on PostgreSQL, silent skip on SQLite) — now engine-agnostic via the same store.
- The admin partial-delete endpoint's guidance message now points at the existing full cascading delete (`DELETE /users/:username` with the admin key, enabled by default via `user-account.delete: ['adminToken']`) instead of claiming none exists.

### Diskless deployment: PostgreSQL platform storage + S3 attachments

Single-core dnsLess deployments in full PostgreSQL mode can now run with **no persistent filesystem on the app host** — every durable byte lives in PostgreSQL and an S3-compatible object store. Verified end-to-end with the app container on a `--read-only` rootfs (tmpfs for caches only).

- **`storages.platform.engine: postgresql`** — platform data (registrations index, user-core map, DNS records, ACME account + TLS certs, observability values, mail templates, invitation tokens, access-request states) is stored in a `platform_kv` table in the same PostgreSQL instance as user data. No rqlited process, no Raft ports, no platform data dir. Boot-time validation refuses the option outside the single-core dnsLess full-PG shape (multi-core keeps rqlite); `check-config` mirrors the same rules.
- **`storages.file.engine: s3`** — new attachment storage engine for AWS S3 / MinIO / Ceph RGW / any S3-compatible store, configured under `storages.engines.s3` (`endpoint`, `region`, `bucket`, credentials or IAM chain, `forcePathStyle`, `keyPrefix`). Streaming multipart uploads; one object per attachment at `<keyPrefix><userId>/<eventId>/<fileId>`.
- **`bin/migrate-platform.js`** — one-shot migration of all platform data between rqlite and PostgreSQL, both directions (`--from/--to`, `--dry-run`, `--force`); adopt the diskless shape on an existing deployment, or move back to rqlite before going multi-core.
- **`bin/config-to-env.js`** (+ `config-to-env` docker subcommand) — converts a YAML config into an env file (`KEY=VALUE`, nested paths joined with `__`, type-exact round-trip) so a deployment can run from `docker run --env-file …` with no config file mounted.
- **Install wizard** — picking dnsLess + postgresql now offers both diskless options; the generated config carries the choices (audit storage follows onto PostgreSQL) or documents them as commented-out appendix blocks when declined, and a sibling `config-to-env.sh` launcher is generated alongside `check-config.sh`.
- **`auth.delete` erases attachments through the storage engine** — account deletion now routes attachment removal through the fileStorage interface, so remote stores (S3) are emptied too; previously only the local user directory wipe covered them (filesystem engine unaffected).
- INSTALL.md gains a "Diskless (PostgreSQL + S3)" section: config recipe, tmpfs guidance for the remaining cache paths, migration runbook, read-only container example.

### Content queries: filter `events.get` by `content` / `clientData`

Two new `events.get` parameters — `content` and `clientData` — each an array of conditions on dot-paths into the corresponding event field, e.g. `[{"path":"drug.codes.atc","in":["G03DA04","B01AC06"]},{"path":"taken","eq":true}]`. Conditions AND together and compose with all existing parameters (`streams`, `types`, time bounds, paging).

- **Operators:** `eq`, `neq`, `in`, `exists`, `gt`, `gte`, `lt`, `lte`, `prefix` (`prefix` covers hierarchical code classes, e.g. ATC `"G03DA"`). Paths use dot-separated segments (`[a-zA-Z0-9_:-]`; colon-namespaced `clientData` keys are queryable) or the reserved `$` addressing the root value of scalar content.
- **Strict JSON-type matching** on both engines: `eq: true` matches JSON `true` only — never `1`, never `"true"`; numbers likewise. A missing path never matches; current event versions only.
- **Always available, indexes optional.** Queries are correct on every deployment with no migration (engines scan). The new platform-wide `storages.contentIndexes` config declares paths to accelerate; the PostgreSQL engine reconciles partial expression indexes against the declaration at startup (created `CONCURRENTLY`, dropped when undeclared). SQLite serves content queries by scan.
- **Capability discovery.** `GET /service/info` advertises `features.contentQueries: true`; custom data stores declare per-field/per-operator support via the new `DataStore.supports` (`@pryv/datastore` 1.1.0), surfaced to clients in the `clientData` of the store's root pseudo-stream (`pryv-datastore:supports`). Conditions aimed at a store without the capability are rejected with `invalid-operation` instead of returning silently-unfiltered results.
- **Errors:** malformed conditions yield `invalid-parameters-format` naming the offending condition; older servers reject the unknown parameters with the same hard 400 signal.
- **lib-js** (`pryv` npm, unreleased branch): conditions pass through `events.get`/`getEventsStreamed`; new `Connection.getLatestByContent(path, values, baseQuery)` (latest event per value, paged — typical form-prefill) and `Service.supportsContentQueries()`.
- **Cross-reference convention:** outbound event references live under the bare `related` key of `clientData` as `{ "<eventId>": "<relation-label>" }`; reverse lookup is an ordinary `clientData` query (`{"path":"related.<eventId>","exists":true}`).

## 2.0.0-rc.1 — 2026-06-03

First Release Candidate of open-pryv.io v2. The runtime has been production-deployed since 2026-04-23 on pryv.me (two-core cluster, 14 real users, 28K events, 264 attachments). lib-js conformance against deployed infra: 168/169 (the missing one is the documented HF case on raw deploys without nginx ingress, see "Known gaps in v2.0.0" below).

### New in `2.0.0-rc.1`: install wizard

```bash
mkdir -p /opt/pryv && cd /opt/pryv
docker run -it --rm -v "$(pwd):/app/pryv" \
  pryvio/open-pryv.io:2.0.0-rc.1 init
```

Interactive single-core install wizard. Hardcodes the in-container mount target to `/app/pryv` (avoids the `/app/config` collision that masks the image's bundled config plugins), auto-discovers the host path from `/proc/self/mountinfo`, and writes three artefacts into the operator's chosen directory:

- `pryv-config.yml` — section-grouped + commented YAML covering service identity, DNS topology (dnsLess or dns-active), HTTP+TLS, Let's Encrypt, auth secrets, app-web-auth3 integration, cluster sizing, and storage engines. Followed by a commented-out optional-sections block (`services.email`, `services.mfa`, `hostings`, `custom.systemStreams`, `observability`, …) operators can uncomment in place.
- `run-pryv.sh` — self-locating launcher (`cd "$(dirname "$0")" && pwd`) that mounts the install dir to `/app/pryv` and runs master.js.
- `check-config.sh` — sibling launcher that validates the config without booting; companion subcommand `check-config <path>` runs the same structural checks (REQUIRED service fields, REQUIRED_WHEN auth secrets, dnsLess vs dns.active, PG creds when applicable).

User-data lives under `<install-dir>/data/` (sibling to the config); the wizard auto-derives this path so the operator answers fewer questions. Both directories ride the same single `-v` mount.

No-arg `docker run pryvio/open-pryv.io` continues to behave exactly as before (boots `bin/master.js`). Anything else passes through (`node --version`, `bash`, …).

### What an implementer pinning to `2.0.0-rc.1` gets

- **Single-binary topology.** One `bin/master.js` process manages API + HFS + Previews workers in one Docker image (`pryvio/open-pryv.io:2.0.0-rc.1`). No more MongoDB, no separate `service-register` / `service-mfa` / `service-mail` containers — all merged into core.
- **Two production-grade user-data engines.** PostgreSQL (default, cross-user queries via shared tables) or SQLite (per-user files, cleaner GDPR Art.17 erasure semantics). Both pass the same 2351-test matrix at parity.
- **Multi-core cluster bootstrap.** `bin/bootstrap.js new-core` issues a passphrase-encrypted bundle on an existing core; new core boots and joins over mTLS-protected Raft. DNS discovery + LE wildcard cert auto-renewal across the cluster, hot-swap via cluster IPC.
- **Built-in observability.** Opt-in New Relic APM provider via `letsEncrypt.atRestKey`-protected secret store (provider façade; second concrete provider plugs in cleanly).
- **Cross-account Messaging & Consent (CMC) plugin.** Federated consent + chat + system notifications between two Pryv accounts. `pryv@3.5.0` + `@pryv/cmc@1.0.1` on npm.
- **Versioned accesses.** `accesses.update` is back with composite-id versioning + audit history; `accesses.getOne` accepts `?includeHistory=true`. socket.io emits `accessUpdated` events.
- **Engine-agnostic schema migrations.** `bin/migrate.js status` / `up` primitive; per-engine `schema_migrations` tracking. Forward-only, integer-versioned, timestamp-named.
- **v1 → v2 migration path.** `dev-migrate-v1-v2` repo + `bin/backup.js --restore`. Production-validated on pryv.me (14 users restored from v1.9.0).

### BREAKING changes since `2.0.0-pre`

Two breaking surface changes have landed since the rolling `:2.0.0-pre` line and the implementer should plan for them up-front. Both have full migration guides below:

- **`/reg/access` polling endpoint response shapes trimmed.** SDK callers using `pryv@>=3.5.0` are unaffected (the SDK speaks the new shape). Pre-3.5.0 SDKs that read `body.url` / `body.returnUrl` / `body.code` / `body.reasonID` need to switch to `authUrl` / `returnURL` / HTTP status / `reasonId`. See the dedicated entry below.
- **MongoDB removed as a user-data storage engine.** Operators running MongoDB-backed deployments must export via `bin/backup.js --export` and re-import into a fresh PostgreSQL (or SQLite) deployment via `bin/backup.js --restore`. See the dedicated entry below.

Additional smaller breaking changes already landed in `2.0.0-pre`: `accesses.create` managed-shared expiry now capped by parent, ID minting algorithm changed cuid v1 → cuid2, `accesses.delete` personal-access no longer cascades, `/reg/hostings` returns slash-terminated URLs. All documented in the per-feature entries.

### Recommended SDK pin

- `pryv@3.5.0` (npm) — handles both `/reg/access` shape changes and the cuid2 ID format.
- `@pryv/cmc@1.0.1` if using CMC.
- `@pryv/monitor@3.5.0` + `@pryv/socket.io@3.5.0` for live updates including the new `accessUpdated` event.

### Known gaps in `2.0.0-rc.1`

- HF-series ingress on raw deploys requires the optional in-process dispatcher (Plan 67) or an nginx vhost (sample at `docs/nginx-ingress-sample.conf`). The deployed-infra lib-js `[CHFA]` case fails without one; the in-process dispatcher closes it for low-volume deployments. Documented in `faq-infra.md`.
- `[ASTE][AS02][TJ8S]` audit time-range test is an intermittent matrix flake (passes in isolation, fires occasionally in the full sequential matrix). Same family as the existing `[ZD22]` baseline noise. Not a runtime bug. Tracked in workspace bug log.
- `[CMCHS-AP][AP01]` CMC back-channel access integrity test is an intermittent matrix flake (~1/2 on test infra; runtime behaviour on deployed infra is unverified pending the RC cut's deploy-validation pass).
- OAuth2 RFC 6749 surface is deferred to post-v2. The current `/reg/access` flow is Pryv-native; OAuth2 will be additive. **(Superseded in a later 2.x release: the OAuth2 authorization-code / PKCE flow shipped additively, along with DPoP, `private_key_jwt` client auth, and token revocation — see the OAuth2 entries above and `docs/oauth2.md`. The `/reg/access` flow remains supported.)**

### Compliance posture

Compliance-matrix work (regulator-row coverage, primitive-citation lattice) is a parallel deliverable. The latest published matrix lives at https://pryv.github.io/compliance-matrix/.

---

## **BREAKING** — `/reg/access` polling endpoint response shapes trimmed

The access-request polling endpoints have been narrowed to expose only the fields each consumer audience actually needs. SDKs (lib-js + downstream apps) get the minimum needed to drive the flow; the auth UI (app-web-auth3 + equivalents) keeps a richer poll response.

### What changed

**`POST /reg/access`** (SDK-facing — create access request):

The response now contains only `{ status, key, authUrl, poll, poll_rate_ms }`. Removed fields: `code`, `url` (was a v1 alias of `authUrl`), `returnUrl` (camelCase duplicate of `returnURL`), `requestingAppId`, `requestedPermissions`, `lang`, `returnURL`, `oauthState`, `clientData`, `serviceInfo`. Echoed inputs and service metadata are reachable via the GET poll path or `/service/info`.

**`GET /reg/access/:key`** (auth-UI-facing on `NEED_SIGNIN`, SDK-facing on terminal states):

- `code` field dropped from the body (it was always the HTTP status, already conveyed by `res.status`).
- `url` (v1 alias of `authUrl`) and `returnUrl` (camelCase duplicate of `returnURL`) dropped.
- `serviceInfo` is now embedded only on the `NEED_SIGNIN` poll — the only response the auth UI actually consumes for that field. SDK polling does not need it (the SDK fetches `/service/info` directly when it wants service metadata).
- `REDIRECTED` responses now emit both `poll` (back-compat with existing SDK rehydration) and a new explicit `redirectUrl` field so consumers don't have to overload `poll`.

**Refused/Error responses** (POST + GET, all forms):

- The `reasonID` field has been renamed to `reasonId` to match the camelCase convention used by the auth UI and by every consumer that actually reads the field. The old `reasonID` spelling never reached any reader and was effectively dead.

### Migration

- SDK callers using `pryv@>=3.5.0` are unaffected — the SDK already speaks the new shapes.
- SDK callers on `pryv@<3.5.0` that read `body.url`, `body.returnUrl`, `body.code`, or `body.reasonID` from `/reg/access` responses must switch to `authUrl` / `returnURL` / HTTP status / `reasonId` respectively, or upgrade.
- Custom auth UIs that depend on `serviceInfo` being present on every poll must read it from the initial `NEED_SIGNIN` poll (still emitted) and cache, or fetch from `/service/info` directly. The `app-web-auth3` build shipped alongside this server release derives a fallback `/service/info` URL from the poll URL.

## **BREAKING** — MongoDB removed as a user-data storage engine

The MongoDB engine has been dropped from open-pryv.io. Supported user-data engines are now **PostgreSQL** (default) and **SQLite** (alternative). InfluxDB remains optional for high-frequency seriesStorage; rqlited remains the only platformStorage.

### What changed at the operator surface

- `storages.base.engine: mongodb` and `storages.engines.mongodb.*` config keys are gone — startup fails with a clear plugin-loader error if `engine: mongodb` is set.
- `STORAGE_ENGINE=mongodb` test harness override is gone.
- The `mongodb` npm dependency is removed from `package.json`; the install footprint shrinks accordingly.
- The `storages/engines/mongodb/` plugin directory is deleted entirely.

### Migration path for existing MongoDB deployments

Use the engine-agnostic backup tool that has been part of the V2 release line:

```bash
# On the MongoDB-backed deployment (this build's predecessor)
bin/backup.js --export --userid <userid>     # exports user data as a JSONL bundle

# On a fresh PostgreSQL-backed deployment of this build
bin/backup.js --restore --bundle <path>      # reads the bundle into PG
```

This is the same path used for the V1→V2 migration and for production MongoDB→PostgreSQL cutovers. Bundles include accounts, streams, events, accesses, profiles, webhooks, and attachments.

### Code-level removals

`components/storage/src/index.ts` drops `getDatabaseSync` + `_ensureMongoDatabase`; test-helpers `dependencies.ts` no longer imports the MongoDB collection classes; `databaseFixture.ts` drops the legacy raw-DB branches; `storages/index.ts` drops the `baseEngine === 'mongodb'` connection bootstrap branch.

### Platform.deleteUser hardening

Shipped alongside the engine removal: `Platform.deleteUser` now discovers PlatformDB entries by username prefix and deletes whatever is present, instead of iterating the mutable `accountStreams.{uniqueFieldNames,indexedFieldNames}` module-level lists at call time. Fixes a latent leak where a fixture user created under one `systemStreams` config couldn't be fully removed after a config change (test-only impact, but the root cause was a production-side fragility).

## SQLite baseStorage — now a complete V2 alternative engine

Counterpart to the MongoDB removal: the SQLite engine is now a real user-data option, not the "not yet implemented" stub that throws at init.

### Engine-choice tradeoff: backup/deletion semantics, not volume

The PG and SQLite engines have **different data-layout shapes**:

- **PostgreSQL** holds all users' data in shared tables keyed by `user_id`. Cross-user queries are cheap; backups via `pg_dump` are a single artefact; a user's data is interspersed with other users' rows in any backup taken before that user's deletion.
- **SQLite** (new) holds each user's data in a **per-user file** at `<userLocalDirectory>/<userId>/baseStorage-<version>.sqlite`. Deleting a user is an `unlink` — the user's data goes away cleanly, and historical backups that haven't yet included this user (or are taken per-user) don't carry the deleted user's rows by default.

This shape difference matters under **GDPR Art.17 / right-to-be-forgotten** + similar privacy-preserving deletion regimes. Operators with stricter deletion semantics, per-user backup orchestration, or per-user retention policies may prefer SQLite. Operators with high-volume cross-user analytics or who already have PG operational tooling stay on PG. Neither is a "low-volume only" choice.

### What ships under `storages/engines/sqlite/src/`

- **Shared baseStorage SQLite** (`DatabaseSQLite`, `LocalTransactionSQLite`): single file at `<sqlite.path>/_shared/baseStorage.sqlite` for cross-user collections (Sessions, PasswordResetRequests).
- **Per-user baseStorage** (`UserBaseStorageDb` + `BaseStorageSQLite`): per-user file at `<userLocalDirectory>/<userId>/baseStorage-<version>.sqlite`. Tables for `accesses`, `profile`, `streams`, `webhooks` with minimal schema (id / headId / deleted as columns + JSON `data` column). MongoDB-style query translation (`$eq`/`$ne`/`$gt`/`$gte`/`$lt`/`$lte`/`$in`/`$type`/`$or`) and update operators (`$set`/`$unset`/`$inc`/`$min`/`$max` with dotted-path nested-object semantics).
- **Collection subclasses**: `AccessesSQLite` (full mirror including integrity-batch delete + `findHistory`/`snapshotHead`), `ProfileSQLite`, `StreamsSQLite` (path computation + treeUtils tree-shape), `WebhooksSQLite` (soft-delete with the same unset list as PostgreSQL).
- **dataStore streams** (`localUserStreamsSQLite`) wired in `localDataStoreSQLite`. Events were already implemented; the engine now ships full dataStore.

Per-test SQLite matrix is clean across `audit`, `business`, `cmc`, `hfs-server`, `mall`, `storages`, etc (1225+ tests passing under `STORAGE_ENGINE=sqlite`). The `api-server` component shares a pre-existing test-helper crash with the now-removed Mongo matrix run (tracked separately) and is verified component-by-component until that is closed.

## `accesses.create` — accepts `:_cmc:*` stream-ids in permissions

`accesses.create` was rejecting permissions referencing the CMC plugin's reserved namespace (e.g. `:_cmc:apps:<app-code>`, `:_cmc:inbox`) with `invalid-request-structure`: *"forbidden character(s) in streamId ':_cmc:...'"*. The auto-create-stream side-effect of personal-access app authorization was hitting the local-store streamId regex (`^[a-z0-9-]{1,100}`), which rejects the leading colon.

The fix skips the auto-create step for `:_cmc:*` stream-ids — the CMC plugin owns provisioning of that namespace (reserved parents auto-provisioned at user creation; user-creatable scopes under `:_cmc:apps:<app>` lazy-provisioned by the plugin or by user-side `streams.create`). Same-shaped permissions on other namespaces (e.g. `:_system:`/`:system:`) are unchanged; truly invalid local stream-ids are still rejected with the same error.

This unblocks app onboarding flows whose `accesses.create` payload mixes local + CMC permissions (e.g. doctor-dashboard via app-web-auth-3, third-party bridges).

Also: the error message for that path is now spelled *"forbidden character(s)"* (was *"forbidden chartacter(s)"*). Clients matching on the message text need to update — matching on `error.id === 'invalid-request-structure'` was always the correct path.

## CMC plugin — features-negotiation now correctly stamped on data-grant `clientData.cmc.features`

Coordinated fix with `@pryv/cmc@1.1.1` (lib-js): the accept handshake now persists the offer-resolved features onto the accepter's data-grant access in `clientData.cmc.features`. Previously the patient-side data-grant ended up with `clientData.cmc.features: null` even when the offer specified default-true values, because the plugin read the negotiated features from the wrong field of the accept trigger (`content.extra`, which is the SDK's user-supplied free-form pass-through) instead of `content.features`.

- **CHANGED** `components/cmc/src/handleAccept.ts`: reads `triggerEvent.content?.features` (was `triggerEvent.content?.extra`). The handler still defaults to `null` when the field is absent, so older `@pryv/cmc < 1.1.1` clients (which don't write `content.features` yet) keep producing `clientData.cmc.features: null` — bump the SDK to get the full negotiation persisted.
- **NO IMPACT** on the offer side (`createInvite` already writes `request.features` verbatim), on doctor-side delivery (`handleIncomingAccept` already mirrors features onto the doctor's inbox event), or on the feature-gating hooks (`handleChat` / `handleSystem` honour `clientData.cmc.features.chat` / `.systemMessaging` exactly as before).

## CMC plugin — security hardening (forge-prevention + reserved-root immutability + internal-stream filtering)

Four route-level guards added to close enforcement gaps in the CMC plugin's `clientData.cmc.*` namespace, reserved-stream lifecycle, peer-side `content.from` stamping, and `:_cmc:_internal:*` visibility. None of these change the wire shape for valid CMC traffic; they add `4xx` rejections for misuse and prune internal events from read responses.

- **NEW** rejection on `accesses.create` / `accesses.update` when `clientData.cmc` is supplied by user code — error id `cmc-clientdata-cmc-forbidden`. The `clientData.cmc.*` namespace (`role`, `appCode`, `counterparty`, `capability`, `requestEventId`, `features`) is populated end-to-end by the plugin via `mall.accesses.{create,update}`; allowing user-supplied values would let a malicious app forge a counterparty role on its own access (bypassing the handshake) or stamp a fake `capability.state`. The CMC plugin's own internal calls go through the mall, bypassing the route hook — no impact on the handshake.
- **NEW** rejection on `streams.delete` when the target is one of the five plugin-auto-provisioned reserved parents (`:_cmc:`, `:_cmc:inbox`, `:_cmc:apps`, `:_cmc:_internal`, `:_cmc:_internal:retries`), under `:_cmc:_internal:*`, or at/under a plugin-managed `chats|collectors` segment of `:_cmc:apps:*` — error id `cmc-reserved-stream-undeletable`. The base permission model (`AccessLogic._canManageStream`) returns `true` for personal accesses, so before this guard a personal token could `DELETE :_cmc:` and silently break every active CMC relationship. User-creatable `:_cmc:apps:<app>:<sub>` streams remain deletable.
- **NEW** `content.from` stamping for non-inbox CMC writes by counterparty-marked accesses. `inboxWriteHook` already stamped from-field on `:_cmc:inbox` writes; the new `cmcCounterpartyFromStampingHook` covers the per-app `chats:*` / `collectors:*` streams so a peer cannot forge `content.from` on `message/chat-cmc`, `notification/alert-cmc`, `notification/ack-cmc`, `consent/scope-request-cmc`, `consent/scope-update-cmc`. The access's stored `clientData.cmc.counterparty.{username, host}` (stamped at handshake from server-derived offer metadata) is the canonical identity that overwrites any user-supplied `from`.
- **NEW** defense-in-depth filter on `events.get` / `events.getOne` / `streams.get` that strips `:_cmc:_internal:*` from query inputs (events.get), returns 404 if a fetched event has any internal `streamIds` (events.getOne — info-leak parity with the existing hidden-system-stream pattern), and prunes the `:_cmc:_internal` subtree from the response tree (streams.get). Today the plugin auto-provisions internal streams with no app-visible permissions so explicit queries return empty anyway; the filter guards against future regressions in the permission system.

## Boot-time `REQUIRED_WHEN` validation — refuse to start on misconfigured feature gates

The boiler's `config-validation` plugin now refuses to boot when a feature-gated configuration key is missing or carries a sentinel value (`REPLACE …`, unresolved `${VAR}`, empty string, `null`). Replaces the previous silent-degradation behaviour — e.g. password-reset emails rendered with a broken `<a href="?resetToken=…">` when `auth.passwordResetPageURL` was absent at request time.

**Upgrade check before `2.0.0-pre.4`** — confirm your `override-config.yml` (or the platform-issued bootstrap bundle) sets:

| Key | Required when |
|---|---|
| `auth.adminAccessKey` | Always |
| `auth.filesReadTokenSecret` | Always (multi-core bootstrap bundles already set this; single-core deploys had no equivalent guard) |
| `auth.passwordResetPageURL` | `services.email.enabled` is `true` OR `services.email.enabled.resetPassword !== false` |
| `letsEncrypt.atRestKey` | `letsEncrypt.enabled: true` |
| `letsEncrypt.email` | `letsEncrypt.enabled: true` |

If any of these were unset or carried a `REPLACE_WITH_…` sentinel on `2.0.0-pre.3`, the core will exit with a non-zero status on `pre.4` boot. The error log names every missing key in a single pass so the fix is one config edit + one restart.

Pryv.me production (use1 + euc1) and HDS production deploys (api-ch1, demo-api-se1) have all five keys populated — no operator action expected. Dokku quickstart / `INSTALL.md` deploys that booted with `default-config.yml` placeholders left in place will need to fill them in before upgrading.

Follow-up to PR #71 (see "Password-reset email" entry below) — the request-time fallback shipped in `pre.3` has been removed; boot-time `REQUIRED_WHEN` makes it structurally unreachable in valid deployments.

## Password-reset email: robust against late-bound `auth.passwordResetPageURL`

> Superseded as of `2.0.0-pre.4` — the request-time fallback documented here was removed and replaced by the boot-time `REQUIRED_WHEN` check above. The `RESET_LINK` Pug substitution is retained.

The `account.requestPasswordReset` mail-sending step now re-reads `auth.passwordResetPageURL` from the config store at request time instead of relying on the module-init `auth` slice capture. The captured slice can be missing values populated later by override-config or extraConfig plugins; when that happened, the Pug template rendered `<a href="?resetToken=…">` — a relative URL with no scheme/host that Outlook/Apple Mail QuickLook silently dropped, leaving the user with an invisible link. Observed in HDS production.

- **Re-read at request time** with a fallback to the captured value (back-compat). — *removed in `pre.4`; the boot-time check above replaces it.*
- **Warn at request time** when `auth.passwordResetPageURL` is missing, so operators see a clear server-side signal instead of debugging from user inboxes. — *removed in `pre.4`; the boot-time check above replaces it.*
- **NEW Pug substitution `RESET_LINK`** — pre-composed full URL (`passwordResetPageURL + '?resetToken=' + encodeURIComponent(token)`). Existing templates that use the two-substitution form `#{RESET_URL}?resetToken=#{RESET_TOKEN}` keep working unchanged; new/updated templates can switch to the single `#{RESET_LINK}` form for robustness against the same class of bug.

## Cross-account Messaging & Consent (CMC plugin)

**Public-facing namespace addition.** The api-server now reserves the `:_cmc:` stream-id namespace for the Cross-account Messaging & Consent plugin. Reserved roots auto-create on-demand at first use; per-app and per-counterparty sub-streams are auto-created by the plugin at acceptance time.

- **NEW reserved namespace** `:_cmc:` — five auto-managed parents:
  - `:_cmc:` (root), `:_cmc:inbox` (one-shot lifecycle, cross-app), `:_cmc:apps` (user-creatable app scopes), `:_cmc:_internal` (plugin-managed), `:_cmc:_internal:retries` (retry queue events).
  - Apps freely create their own app-scope sub-trees under `:_cmc:apps:<app-code>:[<user-path>:]`. The plugin auto-creates `chats` and `collectors` segments below the trigger's stream at acceptance — these names are reserved as plugin-managed.
- **NEW event types** (validated by the api-server's CMC content-validation hook):
  - Lifecycle: `consent/request-cmc`, `consent/accept-cmc`, `consent/refuse-cmc`, `consent/revoke-cmc`.
  - Chat: `message/chat-cmc` (per user-pair stream under the app scope).
  - System channel: `notification/alert-cmc`, `notification/ack-cmc`, `consent/scope-request-cmc`, `consent/scope-update-cmc`.
- **NEW events.create write-hooks**:
  - `cmc-content-validation` — validates `content` against the per-type schema.
  - `cmc-capability-mint` — on `consent/request-cmc`, mints a single-use capability access + per-capability offer / responses streams, stamps `content.capabilityUrl` + `content.capabilityExpiresAt` + `status: 'pending'`.
  - `cmc-inbox-write` — for writes on `:_cmc:inbox` only: validates the access's `clientData.cmc.role === 'counterparty'`, restricts to lifecycle event types, and **server-stamps `content.from` from the access's stored counterparty identity** (unforgeable — any client-supplied `content.from` is overwritten).
  - `cmc-dispatch` — fire-and-forget orchestration loop that fires post-create for every `cmc/*` event: type-routes to the right handler, performs local state changes + outbound HTTPS delivery to the peer, updates the trigger event's `content.status` (`pending → delivered → completed | failed`), and pushes `pubsub.USERNAME_BASED_EVENTS_CHANGED` so the app's socket.io subscription sees every status flip.
- **NEW accesses.update post-hook** — auto-notifies CMC counterparties when a scope-changed access is detected. Writes a local audit event under the user's collectors stream + delivers `consent/scope-update-cmc` to the peer via the access's stored apiEndpoint. The hook is suppressed when the update is initiated by a CMC handler (AsyncLocalStorage-based, runWithSuppression).
- **Federation**: cross-platform AND cross-core deliveries take the standard HTTPS path with the access token in the apiEndpoint URL. No mTLS, no shared CA, no federation auth needed.
- **Retry queue**: zero new storage primitive — retry events live in `:_cmc:_internal:retries` with exponential backoff (1s → 5s → 25s → 125s → 600s cap, max 6 attempts) before being marked `failed-permanent` for operator review.
- **Backwards-compat**: nothing legacy is changed; deployments that don't use CMC see the namespace as inert. No migration required.

See `components/cmc/README.md` for the canonical design, `IMPLEMENTERS-GUIDE.md` for app integration, and `INTERNALS.md` for the orchestration flow diagrams.

## Audit + socket.io for versioned accesses (Plan 66 Phase E)

- **NEW** every audit row written under a **versioned** access (one whose `serial` is non-null) now carries **two** access-stream ids: the bare `access-<base>` (unchanged shape) AND the composite `access-<base>:<serial>` (specific contract version). Audit queries by `streamIds: ['access-<base>']` keep returning every record across all versions — fully backwards-compatible. New version-specific queries can target `access-<base>:<K>` directly. Never-updated accesses keep emitting only the bare streamId, so this is a no-op until `accesses.update` is first invoked.
- **NEW socket.io event** `accessUpdated` — fired on the user's socket.io namespace right after a successful `accesses.update`, alongside the existing coarse-grained `accessesChanged` event. The new event carries a structured payload `{ type: 'access-updated', accessId: '<base>:<serial>', serial }` so fine-grained subscribers can react to a specific update without refetching. The legacy `accessesChanged` event continues to fire (arg-less) for any access change — existing SDK consumers keep working unchanged.
- **Why the dual emission**: Plan 66 §7.1 — coarse-grained event for backwards compat, fine-grained event with serial for new consumers that want to act on the specific update. Token-scoped notification (broadcast to the shared-access recipient on a separate device) remains out of scope; backlogged at `XXX-Backlog/SCOPED-NOTIFICATION.md`.

## `accesses.getOne` + composite-id wire format applied (Plan 66 Phase D)

- **NEW** `GET /accesses/:id` → `accesses.getOne`. Returns the access identified by the path id. The id can be either bare `<base>` (returns the current head) or composite `<base>:<serial>`:
  - composite matching current serial → current head.
  - composite for an older serial → the historical snapshot row + a `current: '<base>:<currentSerial>'` hint pointing at the live head. Mirrors GitHub's `GET /repos/X/Y/commits/<sha>` behaviour for ref-by-version.
  - composite for a serial that never existed (or bare on a versioned access whose serial doesn't match) → `404 unknown-resource`.
- **NEW** `accesses.getOne ?includeHistory=true` — opt-in flag (default `false`, mirrors `events.getOne`). When set, the response includes a `history: [...]` array of every historical snapshot in chronological order (oldest first). Each history entry uses the composite id of the frozen version. The list endpoint `accesses.get` does NOT take this flag today (singular case covers the typical "audit this access" use case; list-side support is intentionally deferred).
- **Composite wire format now consistently applied.** Every `accesses.*` response (get, getOne, create, update, checkApp, accessDeletions) now serialises `id`, `createdBy`, and `modifiedBy` using the new composite format when a corresponding `serial` exists in storage. Never-updated accesses still serialise as bare cuids — fully backwards-compatible. The previously-internal `serial` / `createdBySerial` / `modifiedBySerial` fields are kept off the wire (stripped at the api-server seam to stay within the schema's `additionalProperties: false` whitelist).
- **App visibility on `getOne`:** an `app` caller can fetch only its own access (self) or shareds it directly manages (chain match by `base`). Other accesses return `unknown-resource` — no info leak via differentiated error.
- **`accesses.checkApp` unchanged in semantics**: still matches against current heads only (no opt-in for historical matching). Plan 66 Q12.3=a — the whole point of revoking/narrowing is the app loses scope, not that it can silently re-claim it.

## `accesses.update` is back — versioned, chain-checked, composite-id (Plan 66 Phase C)

- **NEW** `PUT /accesses/:id` — `accesses.update` is no longer a `goneResource` stub. It mutates the head row, snapshots the prior state into history (single-collection `headId` shape), and bumps the access's `serial`. The returned access carries the new wire-format composite id `<base>:<serial>` (or bare `<base>` when never updated).
- **Mutable fields:** `name`, `deviceName`, `permissions`, `expireAfter` / `expires`, `clientData`. Immutable: `token`, `type`, `createdBy`, `id`, `lastUsed`, `created`, `modified`, `modifiedBy`. Sending any field outside the mutable whitelist returns `invalid-parameters-format`.
- **Who can update what:** `personal` accesses are immutable (no caller can update them). An `app` access can update only the `shared` accesses it directly manages (chain match by `base`, so a future-versioned app still matches). `shared` accesses cannot update anything. No self-update is permitted via this method (selfrevoke stays available via `accesses.delete`).
- **Chain rules enforced on update:**
  - **A** — a managed `shared`'s new `permissions` must remain a subset of its managing `app`'s permissions.
  - **B / C** — narrowing an `app`'s permissions (or `expires`) is strict-rejected if any of its managed shareds would now sit outside the new scope or outlive the new expiry. Error includes `data.offendingChildren: [ids]` so the caller can resolve children first and retry.
  - **D** — a managed `shared`'s `expires` cannot exceed its managing `app`'s `expires` (parent with `expires: null` imposes no cap).
- **Composite-id conflict (NEW error)** — `accesses.update` and `accesses.delete` now require the caller's id to match the current head's `serial`. A stale composite returns **`409 stale-resource`** with `data: { provided, currentSerial }`; refetch the access and retry with the current head id. Bare `<base>` is only valid on a never-updated access; the same `409` fires if the access has since been versioned.
- **Soft-deleted access → `unknownResource`** — no info leak via differentiated error.
- **NEW pubsub event** — every successful update emits both `USERNAME_BASED_ACCESSES_CHANGED` (existing, backwards-compat) and `ACCESS_UPDATED { accessId: '<base>:<serial>', serial }` on the owner's channel. Recipients of shared-token credentials see the new scope on their next API call (token-scoped notification is out of scope, backlogged at `SCOPED-NOTIFICATION.md`).
- **Cache invalidation** — `cache.unsetAccessLogic` fires for the updated base alongside the storage write, parallel to the existing `accesses.delete` pattern. Auth-by-token lookups observe the new permissions immediately.
- **Composite-id conflict also on `accesses.delete`** — `DELETE /accesses/:id` validates the same way; pass the composite id you last read or accept a `409 stale-resource`. The subsequent delete path still operates on the bare base internally.

## `accesses.create` — managed shared expiry now capped by parent (Plan 66 Phase B, BREAKING)

- **BREAKING** When an `app` access creates a `shared` access scoped under it, the new shared's `expires` (resolved from `expireAfter` if provided) now cannot exceed the managing app's `expires`. Violations return `invalid-operation` with `data: { parentExpires, requestedExpires }`. This was previously allowed and would silently produce a shared access that outlived its managing parent — confusing audit and breaking the symmetry with `accesses.update`'s chain rules.
- **Edge case unchanged**: when the managing access has no `expires` (e.g. typical personal-issued app accesses), no cap applies. Practically this means the vast majority of integrations — which create accesses with `expireAfter` under a personal token — are unaffected.
- **What to change**: integrations that issue shared accesses with a longer lifetime than the managing app must instead extend the managing app's expiry first (or reissue both).
- **Why now**: Plan 66 introduces `accesses.update` with the same chain rule, and applying it only on update would have produced asymmetric behavior. Retrofitting `create` is the consistency call.

## High-frequency series — in-process dispatch from the public port

- **CHANGE** `POST /<user>/events/<id>/series` and `POST /<user>/series/batch` are now reachable on the **same public port** as the rest of the API (typically `:443` or `http.port`), routed in-process to the HFS worker on `:4000` by a dispatcher in front of api-server. Previously these endpoints only worked if (a) clients reached port `:4000` directly, or (b) an external reverse-proxy (nginx etc.) routed them. Setting `cluster.hfsWorkers: 1` is sufficient — no extra ingress required.
- **CHANGE** SDKs that read `features.noHF` on `/service/info` short-circuit cleanly when the deployment isn't serving HF (i.e. `cluster.hfsWorkers === 0` and no explicit `service.features.noHF: false` override). Combined with this in-process dispatcher, the previous opaque "Failed loading serie: undefined" failure mode no longer occurs on either path: HFS is either reachable on the same port as the API or explicitly advertised as unavailable.
- **Deployment notes**: this is the **quick / out-of-the-box** ingress for raw deploys (`node bin/master.js` under systemd, etc.). For long-term high-throughput installs, front the cluster with nginx — a reference vhost ships under `docs/nginx-ingress-sample.conf`. nginx is more efficient and unlocks edge features (rate-limiting, header munging, static assets); the in-process dispatcher stays present but is bypassed because external traffic doesn't hit it.
- **Why**: customers running raw deploys (no Dokku, no nginx) and wanting HF were previously stuck with workers that started cleanly on `:4000` but were unreachable from outside the host. The Dokku-flavoured installs sidestepped this with a per-app nginx snippet; raw deploys had no equivalent. The in-process dispatcher closes that gap.

## `accesses.delete` — personal-access delete no longer cascades

- **CHANGE** `DELETE /accesses/:id` on a `personal`-type access no longer cascade-deletes the app/shared accesses it created (the ones with `createdBy === <that personal access id>`). The response's `relatedDeletions` is empty/absent in that case, and the descendant accesses survive in storage.
- **Unchanged** for `app` and `shared` deletes: cascade still applies — every descendant access (filtered to not-self + not-expired) is included in `relatedDeletions` and removed alongside the parent.
- **Why** the in-source comment ("deleting a personal access does not delete the accesses it created") has been the documented intent since 2023, but an operator-precedence typo (`!type === 'personal'` parses as `(!type) === 'personal'` → always false) made the early-return branch dead and personal deletes silently cascaded. Personal access tokens are session tokens; cascading on session-delete wiped out every app/shared the user had granted while logged in, which surprises users on logout/session-rotation flows. Comment and behavior now match.
- **Migration note** for callers that relied on the cascade-on-personal-delete behavior: explicitly delete each child access (`DELETE /accesses/:childId`) before deleting the personal access, or use `app`/`shared` deletes which still cascade.

## `audit.syslog.active` defaults to `false`

- **CHANGE** `config/default-config.yml`: `audit.syslog.active` now defaults to `false`. Operators on bare-metal hosts with a syslog daemon listening on `/dev/log` (rsyslog / journald) who want the host-syslog mirror must set `audit.syslog.active: true` in `override-config.yml`. The per-user audited streams (`audit.storage.*`) are unaffected — the existing audit data path keeps emitting unchanged.
- **Why**: containerized deploys are now the dominant install shape and typically have no syslog daemon. The previous default crashed api-server workers on the first audited request (`ENOENT` from `sendto(2)` on a missing socket path bubbled to `uncaughtException` because `winston-syslog` emits `'error'` with no listener). The transport now also has a defensive `'error'` listener that downgrades these to a `warn` log line, so accidental misconfiguration no longer crashes workers regardless of this flag.

## `POST /system/admin/certs/force-renew` — admin route

- **NEW** `POST /system/admin/certs/force-renew` — triggers an immediate ACME renewal of the cluster's TLS cert, bypassing the daily `renewBeforeDays` check. Body `{ "hostname": string? }` (optional — defaults to the configured primary hostname). Response on success: `200 { ok: true, hostname, issuedAt, expiresAt }`. Response on operator-grade failure: `400 { ok: false, error: string }` (e.g. core is not the renewer, ACME upstream rejection, timeout). Auth: `auth.adminAccessKey` via the `Authorization` header (unauth → 404, same contract as every other `/system/*` route).
- **BEHAVIOUR**: only the core configured with `letsEncrypt.certRenewer: true` runs the renewal; calling the route on a non-renewer core returns `400 { error: "core is not the renewer" }`. Newly-issued cert + account material is replicated to peers via the existing rqlite `tls-cert/<hostname>` keyspace, hot-swapped into the running `https.Server` via `setSecureContext` IPC, and materialized to disk by every core.
- **TIMEOUT**: master replies within 180 s — long enough to absorb DNS-01 propagation + LE issuance round-trip in normal conditions. A timeout returns `400` with an `error` describing the upstream failure mode.
- **Why**: previously operators had to wait until the cert hit `renewBeforeDays` or stop+restart the renewer with a clock skew to force an early renewal. Useful for incident response (compromised key, hostname change, missed expiry alarm) and for drilling the renewal path in staging.

## `bin/bootstrap.js init-ca-holder` — new subcommand

- **NEW** `node bin/bootstrap.js init-ca-holder` mints the CA-holder core's own cluster-CA-signed node cert + key and merges `storages.engines.rqlite.tls.{caFile,certFile,keyFile,verifyClient:true}` into `override-config.yml`. Operators promoting a single-core deploy to multi-core run this once on the existing core before issuing the first `new-core` bundle to a peer.
- **Flags**: `--ca-dir <path>` (default `/etc/pryv/ca` or `cluster.ca.path`), `--tls-dir <path>` (default `/etc/pryv/tls` or `http.ssl.tlsDir`), `--no-write-config` (skip the override-config merge if you want to manage TLS pointers by hand).
- **Idempotent**: re-running on a host that already has CA + TLS material + matching config exits with `(existing)` notes and no rewrites — safe to script.
- **Why**: previously the CA-holder core's rqlited served plain TCP while joiners' rqlited tried mTLS with `verifyClient:true`, so cluster formation stalled until the operator hand-minted the holder's cert (the Plan-36 one-off `issue-use1-cert.js` workaround). Now the same code path that joiners use produces the holder's cert.

## Bootstrap bundle now propagates `letsEncrypt.atRestKey`

- **CHANGE** `bin/bootstrap.js new-core` reads `letsEncrypt.atRestKey` from the issuing core's resolved config and embeds it in the encrypted bundle. The joining core's `bin/master.js --bootstrap` writes it into `override-config.yml` automatically — operators no longer need to copy the value into every core's config by hand.
- **Backwards-compat**: when the issuer hasn't set `letsEncrypt.atRestKey` (or it's still on `REPLACE ME`), the field is omitted and operators continue to sync by hand. Existing clusters bootstrapped before this change keep working unchanged.
- **Operator caveat**: once `atRestKey` is set on a cluster, every core must agree forever; rotating it would require re-encrypting every cert + ACME-account row in rqlite. Losing it means re-issuing every LE cert.
- **Why**: removes one operator-sync step + a class of bugs where two cores ended up encrypting cert rows with different keys, blocking cross-core decryption.

## `/reg/hostings` — `availableCore` URLs are now slash-terminated

- **CHANGE** `GET /reg/hostings` response: every `regions.<region>.zones.<zone>.hostings.<h>.availableCore` now ends with `/`, matching the long-standing `serviceInfo.{register,api,access}` convention. Empty-string for unavailable hostings is unchanged.
- **CHANGE** `GET /reg/cores` response: `core.url` is also slash-terminated. Same convention.
- **CHANGE** wrong-core 421 response (`error.coreUrl`) follows the same convention.
- **Client compatibility**: clients that did `host + 'users'` previously produced `https://single.example.devusers`. Doing `host + 'users'` now produces `https://single.example.dev/users` — the *intended* behaviour. Clients that pre-strip-and-re-add the trailing slash continue to work unchanged.
- **Why**: a deploy session surfaced the malformed-URL pattern (`https://single.api.datasafe.devusers`) on a fresh single-core; same drift was confirmed on `reg.pryv.me`. Centralized in `Platform.coreIdToUrl()`.

## ID minting algorithm — cuid v1/v2 → cuid2

- New event / stream / access / webhook / session / password-reset IDs are now minted with `@paralleldrive/cuid2`. Format is **24 lowercase alphanumeric characters, first char a letter, no prefix** — distinct from the legacy cuid v1/v2 format (`c` prefix + 24 chars, 25 total).
- Existing IDs in production databases remain valid; this is purely a forward-going change.
- **Client compatibility**: clients that locally validate IDs against the legacy `^c[a-z0-9-]{24}$` pattern need to relax their regex to accept the new shape too. The recommended permissive pattern is `^([a-z][a-z0-9]{23}|c[a-z0-9-]{24})$`. Server-side schema validation already accepts both.
- **Why**: the original `cuid` package is deprecated by its author in favour of cuid2; cuid2 has cluster-aware entropy and a stronger collision profile.

## 2.0.0-pre — Publication as open-pryv.io

### In-process mail delivery — optional replacement for the external service-mail process

- **NEW**: `services.email.method: in-process` — render + send welcome + reset-password emails inside the api-server workers, no separate `service-mail` process. Templates live in PlatformDB, cluster-wide.
- **CONFIG** (unchanged back-compat path) — `services.email.method: microservice` keeps calling the external `pryv/service-mail` over HTTP for deployments that still run it. Default stays `microservice` in this release; a follow-up release flips the default to `in-process` once both modes have had production exposure.
- **CONFIG** — `services.email.{smtp,from,defaultLang,templatesRootDir,welcomeTemplate,resetPasswordTemplate,enabled}`. SMTP creds + sender stay per-core in `override-config.yml` (operator-local, not replicated); template content lives in PlatformDB (cluster-wide, rqlite-replicated).
- **NEW**: admin HTTP API under `/system/admin/mail/` for editing templates without a deploy:
  - `GET /system/admin/mail/templates` — list `[{type, lang, part, length}]`.
  - `GET /system/admin/mail/templates/:type/:lang/:part` — raw Pug source (`text/plain`).
  - `PUT /system/admin/mail/templates/:type/:lang/:part` — body `{ pug: string }`; triggers cross-worker refresh.
  - `DELETE /system/admin/mail/templates/:type/:lang/:part` — removes one part; `DELETE .../:type/:lang/` (no part) wipes both html + subject for that lang.
  - `POST /system/admin/mail/send-test` — body `{ type, lang, recipient }` — triggers a real SMTP send with stub substitutions. Handy for smoke-testing a new template.
  - Auth: `auth.adminAccessKey` via the `Authorization` header. Unauthorized requests return 404 (same contract as every other `/system/*` route — deliberate, to avoid advertising the surface).
- **NEW**: `bin/mail.js` standalone admin CLI — same shape as `bin/observability.js`. Subcommands: `templates list`, `templates get <type> <lang> <part>`, `templates set <type> <lang> <part> --file <path>`, `templates delete <type> <lang> [part]`, `templates seed --from <dir>`, `send-test <type> <lang> <recipient>`.
- **BEHAVIOUR** — in-process mode uses `nodemailer` under the hood. `smtp.sendmail: true` + `smtp.path: /usr/sbin/sendmail` supported for dev. High-frequency mail (bulk) is still out of scope; fail-fast semantics unchanged (existing callers treat mail failures as non-fatal).
- **DOC**: [Email configuration](https://pryv.github.io/customer-resources/emails-setup/) rewritten for both modes, with the PlatformDB keyspace + CLI + admin-API + cluster propagation notes.

### Optional observability (APM) — New Relic as first provider

- **NEW**: opt-in observability layer with a provider-agnostic façade (`components/business/src/observability/`) and a single concrete provider today — **New Relic**. Other backends (Datadog / OpenTelemetry / Sentry) can be added later without touching business code or the admin CLI base.
- **CONFIG** (PlatformDB keyspace `observability/*`, cluster-wide, AES-256-GCM encrypted at rest for secrets):
  - `observability.enabled` — boolean. Default off.
  - `observability.provider` — `"newrelic"` (only option in this release).
  - `observability.appName` — cluster-wide label. Defaults to `open-pryv.io (<dns.domain>)`.
  - `observability.logLevel` — `error` | `warn` | `info` | `debug`. **Default `error`** — only errors ship to the provider; raise explicitly to capture warns/info during incidents.
  - `observability.newrelic.licenseKey` — ingest license key. Encrypted via HKDF-derived key from `auth.adminAccessKey`.
- **CONFIG**: local `observability.enabled: false` in `override-config.yml` always wins over PlatformDB — emergency kill-switch for a single misbehaving core.
- **NEW**: `bin/observability.js` admin CLI — standalone (no HTTP dep), manages PlatformDB directly. Subcommands: `show`, `enable <provider>`, `disable`, `set-log-level`, `set-app-name`, `newrelic set-license-key`. License key value never echoed.
- **BEHAVIOUR**: reported APM hostname = `new URL(core.url).hostname` (e.g. `core-use1.pryv.me`) — matches `/reg/hostings`, LE cert SAN, and operator dashboards. No separate "APM host name" field to curate.
- **BEHAVIOUR**: agent enforces `high_security: true`. Authorization / cookie / proxy-authorization headers and request bodies are never forwarded to the provider.
- **DEPENDENCY**: `newrelic` added under `optionalDependencies`. Installs that can't fetch it still succeed; observability simply refuses to activate.
- **DOC**: [Observability (APM)](https://pryv.github.io/customer-resources/observability/) — operator guide covering enable / rotate / log levels / disable / NRQL validation queries.

### Multi-core registration + `/service/info` + `/reg/access` (dnsLess=false)

- **BEHAVIOUR**: Cross-core `POST /users` is now a server-side transparent HTTPS forward — landing core HTTPS-proxies the POST to the selected hosting's core and returns its response verbatim. Clients receive a single normal registration response (`{username, apiEndpoint}`) regardless of which core DNS round-robin directed them to. The legacy `{core: {url: …}}` redirect response shape is no longer emitted in multi-core mode; v1-era SDKs that relied on re-POSTing should be updated to ignore `res.body.core` — the new shape is compatible (target's response has no `core.url`).
- **NEW**: `service.version` field in `/service/info`. Populated from the server's API version (e.g. `"2.0.0-pre.2"`). SDKs (lib-js, app-web-auth3) read this to select the direct-core `/users` registration endpoint. Older SDKs without the gate fall back harmlessly.
- **CHANGED (multi-core only)**: `/service/info`'s `register` and `access` URLs now use the distribution-reserved subdomains — `register: https://reg.{domain}/`, `access: https://access.{domain}/access/` — instead of the core-specific FQDN. The embedded DNS auto-publishes `reg.{domain}`, `access.{domain}`, `mfa.{domain}` to every available core, so these URLs are core-symmetric and load-balanced by DNS. `dnsLess.isActive: true` deployments are unchanged.
- **NEW (multi-core only)**: `GET /service/info` at the root of reserved subdomains (e.g. `https://reg.{domain}/service/info`, `https://access.{domain}/service/info`). Alias for `/reg/service/info`. Lets SDKs bootstrap from the register subdomain directly without knowing the `/reg/` path prefix.
- **NEW (multi-core only)**: Hostname-path mapping — requests to `reg.{domain}/<path>`, `access.{domain}/<path>`, `mfa.{domain}/<path>` are handled as `/reg/<path>` internally. Lets clients use v1-style rootless URLs (`reg.pryv.me/perki/server`) while the internal routing stays under `/reg/*`. Idempotent — clients that still send the `/reg/` prefix continue to work.
- **CHANGED**: `POST /reg/:uid/server` now looks up the user's home core via the replicated PlatformDB (`user-core/<username>`) instead of the per-core SQLite index, so any core in a multi-core cluster answers correctly. Returns 404 with `unknown-user` when no mapping exists, same shape as before.
- **CHANGED**: `POST /reg/access` response includes `authUrl` (popup sign-in URL, built from `access.defaultAuthUrl` + query params) alongside `status`, `key`, `poll`, and `poll_rate_ms`. `poll` is built from the local `core.url` rather than the cluster-wide `service.register`, making it core-affine: subsequent poll GETs reliably hit the core that owns the in-memory state.
- **CHANGED**: `GET /reg/access/:key` NEED_SIGNIN response also includes `poll`, `authUrl`, `lang`, `returnURL`, and `serviceInfo`. Clients that re-hydrate their state from the poll body (some lib-js / app-web-auth3 code paths) now see a complete state shape.
- **CONFIG (multi-core only)**: `service.{name,serial,home,support,terms,eventTypes}` are now **required** — master fails fast at startup with a clear "Configuration is invalid at [service]" error listing the missing fields. Previously a missing `service:` block resulted in an api-server crash loop with no surfaced cause.
- **CONFIG**: `access.defaultAuthUrl` — URL of the deployed auth UI (e.g. `https://pryv.github.io/app-web-auth3/access/access.html` for the public static build, or your own fork). Populated into the `authUrl` field of `/reg/access` responses.
- **CONFIG**: Unresolved `${VAR}` env-var placeholders in any config string now fail startup fast with a clear error naming the missing variable. Previously `path: "${PRYV_LOGSDIR}/api-server.errors.log"` with `PRYV_LOGSDIR` unset would silently create a literal `${PRYV_LOGSDIR}` directory on disk. Respects the `active: false` / `enabled: false` block-skip (placeholders inside disabled blocks are ignored).
- **FIX (regression)**: Welcome-mail and other account-stream-derived fields (`email`, etc.) now work under `NODE_ENV=production` even when `production-config.yml` does not override `custom.systemStreams.account`. Previously the `systemStreams` plugin ran synchronously before `@pryv/boiler` loaded `default-config.yml`, so `accountMap` missed `:system:email` and `POST /users` silently returned 201 without ever reaching `sendWelcomeMail` with a valid recipient. Plugin is now registered as `pluginAsync` so it sees the fully-loaded config.

### Schema migrations — engine-agnostic runner + CLI
- **BREAKING (upgrade path)**: v1 → v2 is **not** an in-place upgrade. To bring a v1 install to v2:
  1. Bring the v1 install up to **v1.9.3** using the code on the `release/1.9.3` branch (its MongoDB migrations handle that hop).
  2. Export v1.9.3 data with **`dev-migrate-v1-v2`** (see that repo's README).
  3. Restore the produced archive into v2 via `node bin/backup.js --restore`.

  All legacy in-place MongoDB migrations (`1.9.0`–`1.9.4`) and the `versions` collection/table have been removed from the v2 codebase. Attempting a direct `git pull + npm install` from a v1 data directory into v2 will leave orphaned data that v2 does not understand.
- **NEW**: Engine-agnostic schema migration runner. Each migration-capable engine (currently PostgreSQL and rqlite) tracks its own integer version in a `schema_migrations` table/row; each migration bumps it by +1. Filename format is `YYYYMMDD_HHMMSS_<slug>.js` (timestamped for branch-safety). See `storages/interfaces/migrations/README.md` for conventions. Forward-only — `down()` is not executed by the runner.
- **NEW**: `bin/migrate.js` admin CLI for standalone migration operations. Subcommands:
  - `status` — per-engine current version + pending migrations (YAML)
  - `up [--target N] [--dry-run]` — apply pending migrations, optionally up to version N, optionally preview-only
- **CHANGED**: Config key `cluster.runMigrations` (default true) → `migrations.autoRunOnStart` (default true). Master applies pending migrations across all migration-capable engines before forking workers. Set to `false` to run them manually with `bin/migrate.js`.

### Persistent DNS records — management endpoints and CLI
- **NEW**: `DELETE /reg/records/:subdomain` — admin-key protected route to remove a persisted runtime DNS record. Symmetric to `POST /reg/records`. Returns 404 when the subdomain has no persisted record, 403 without admin auth. Master process is nudged over IPC so the local DnsServer drops the entry immediately; remote cores see the change on their next periodic refresh.
- **NEW**: `bin/dns-records.js` admin CLI for managing persistent DNS records directly in PlatformDB — useful during bootstrap, disaster recovery, or when the API itself is misconfigured and cannot be reached. Subcommands:
  - `list` — print all persisted records as YAML.
  - `load <file>` — upsert records from a YAML file. `--dry-run` to preview, `--replace` to delete records not present in the file.
  - `delete <subdomain>` — remove one record.
  - `export [file]` — dump to a YAML file (stdout if omitted).

  File format:
  ```yaml
  records:
    - subdomain: _acme-challenge
      records:
        txt: ["validation-token"]
    - subdomain: www
      records:
        a: ["1.2.3.4"]
  ```
  The CLI opens the storages barrel directly so it works with or without `master.js` running; a running DnsServer picks up changes within its refresh interval (default 30 s).

### Auto-renewed public TLS certificates (Let's Encrypt)
- **NEW**: Opt-in `letsEncrypt.*` config block. When `letsEncrypt.enabled: true`, the core issues and auto-renews the public-facing SSL certificate on its own — no more `certbot` cron / manual cert rotation. Supports both HTTP-01 (single-host) and DNS-01 (wildcard) challenges. Challenge type and hostnames are **derived from the existing topology config** (`dnsLess.publicUrl` → single host HTTP-01, `core.url` → single host HTTP-01, `dns.domain` → `*.{domain}` + apex via DNS-01), so there is no separate `hostnames` list to keep in sync.
- **Defaults:** feature is OFF (`enabled: false`) — existing deployments see no behaviour change. Operators who already terminate TLS in a reverse proxy (Caddy / Traefik / nginx-proxy-manager handling ACME on its own) keep doing that and leave `letsEncrypt.enabled: false`.
- **NEW**: Certificate material — the ACME account key plus every cert's private key — is **encrypted at rest** in rqlite (AES-256-GCM with a key derived from an operator-supplied `letsEncrypt.atRestKey`). A stolen rqlite snapshot alone does not yield a usable private key.
- **NEW**: `letsEncrypt.certRenewer: true` — set on **exactly one** core (typically the cluster CA holder) to designate it as the ACME renewer. That core runs the daily check; on renewal it writes the new cert row to rqlite, which replicates to every other core, which then picks it up on its next file-materialization tick.
- **NEW**: `letsEncrypt.onRotateScript` — optional absolute path to a script invoked on every successful cert rotation on that core. Receives `PRYV_CERT_HOSTNAME` / `PRYV_CERT_PATH` / `PRYV_CERT_KEYPATH` in env. Typical contents: `nginx -t && nginx -s reload` or `systemctl reload caddy`. Non-zero exit logs and keeps going; no retry.
- **NEW**: `bin/master.js` broadcasts a cluster IPC message after each rotation so HTTPS workers hot-swap the TLS context via `https.Server.setSecureContext()` — new TLS handshakes use the new cert, in-flight connections continue uninterrupted, no worker restart.
- **NEW**: `GET /system/admin/certs` — admin-key-protected route returning `{ certs: [{ hostname, issuedAt, expiresAt, daysUntilExpiry }] }`. PlatformDB metadata only — never the PEM material itself.

### Multi-core bootstrap CLI + Raft mTLS
- **NEW**: `bin/bootstrap.js` — operator CLI that issues a sealed bundle for a new core joining a multi-core cluster. Subcommands:
  - `new-core --id <coreId> --ip <ip> [--url <url>] [--hosting <h>] [--out <path>] [--token-ttl <ms>]` — generates the cluster CA on first call, signs a node cert for the new core, mints a one-time join token, pre-registers the new core in PlatformDB (`available:false`) and DNS (`{core-id}.{domain}` + appends to `lsc.{domain}`), assembles + encrypts the bundle (AES-256-GCM, scrypt KDF) and writes it to `--out` (default `./bootstrap-<id>.json.age`). Prints the passphrase, file path and expiry.
  - `list-tokens` — prints active (un-consumed, un-expired) tokens.
  - `revoke-token <coreId> [--ip <ip>]` — revokes active tokens for a core; with `--ip`, also unwinds the DNS + PlatformDB pre-registration.
- **NEW**: `bin/master.js --bootstrap <bundle> --bootstrap-passphrase-file <pass>` — consume mode for a fresh core. Decrypts and validates the bundle, writes `override-config.yml` and TLS files (`/etc/pryv/tls/{ca,node}.{crt,key}`), POSTs an ack to the bundle's ack URL with TLS pinned to the bundled CA, deletes the bundle on success, then chains into normal startup.
- **NEW**: `POST /system/admin/cores/ack` — endpoint the new core POSTs to. Authenticated by the one-time join token in the request body (NOT the admin key — the new core authenticates by token). Body: `{ coreId, token, tlsFingerprint }`. On success, flips PlatformDB's `available:true` for the core and returns a snapshot of the cluster's cores. Replays return HTTP 401.
- **NEW**: `storages.engines.rqlite.tls.{caFile, certFile, keyFile, verifyClient, verifyServerName}` config — enables mutually-authenticated TLS on the Raft channel. When unset (default `tls: null`), rqlited spawns with plain TCP exactly as before — single-core and existing VPN-protected multi-core deployments are unchanged.
- **NEW**: `cluster.ca.path` (default `/etc/pryv/ca`) and `cluster.tokens.path` (default `/var/lib/pryv/bootstrap-tokens.json`) config — used only by `bin/bootstrap.js` and the matching ack endpoint.

### Docker image
- **RENAMED**: Docker image `pryvio/core` → `pryvio/open-pryv.io` for the v2 line. Pull `pryvio/open-pryv.io:2.0.0-pre` (and the per-commit `pryvio/open-pryv.io:2.0.0-pre-<sha>` tag) instead of `pryvio/core:*`. The `pryvio/core` repository is preserved for the v1 line (`1.9.3` and earlier) and is no longer updated.

## Multi-core (DNSless variant)

- **NEW**: `core.url` config override (per-core, top-priority). Set explicit URLs in DNSless multi-core deployments where DNS is managed externally and FQDNs cannot be derived from `{core.id}.{dns.domain}`. Other cores discover this URL via `Platform.coreIdToUrl()`, which now reads from a PlatformDB-backed in-memory cache populated on `Platform.registerSelf()`.
- **NEW**: `Platform.registerSelf()` now writes `url` into core info in PlatformDB so other cores can resolve the explicit URL via `/reg/cores`, `/system/admin/cores`, and the wrong-core middleware.
- **NEW**: HTTP 421 Misdirected Request returned by `/:username/*` routes when the user is hosted on a different core in a multi-core deployment. Response shape: `{ error: { id: 'wrong-core', message, coreUrl } }`. Clients (SDKs) MUST retry against `coreUrl` directly — there is no HTTP redirect (cross-origin redirects strip Authorization headers, WebSockets cannot follow). The middleware is mounted on `/:username/*` only; `/reg/*` and `/system/*` are intentionally load-balanced. No-op in single-core mode.
- **CHANGED**: `GET /system/admin/cores` and `/reg/cores` now return the explicit `core.url` when set; otherwise fall back to `https://{core.id}.{dns.domain}` derivation as before.

## Known gaps in v2.0.0

- **OAuth2 authorization code flow** (RFC 6749 `/oauth2/authorize`, `/oauth2/token`, client registration, refresh tokens, PKCE) is **not** in v2. Clients that need OAuth2-style authorization must continue using the existing `/reg/access` polling flow (ported from the former `service-register`). **(Superseded: this flow shipped additively in a later 2.x release — `/oauth2/authorize`, `/oauth2/token`, PKCE, refresh tokens, DPoP, and client revocation are now available; see the OAuth2 entries above and `docs/oauth2.md`. The `/reg/access` polling flow remains supported.)**

## Multi-factor authentication (merged from former service-mfa)

- **NEW**: `POST /{username}/mfa/activate` — start MFA setup; personal access token required. Body carries the profile content (e.g. `{ phone: '+41...' }`) used as template substitutions for the SMS provider. Returns `{ mfaToken }` (HTTP 302).
- **NEW**: `POST /{username}/mfa/confirm` — confirm MFA activation. Authorization header is the `mfaToken` from activate. Body has the SMS `code`. On success returns 10 recovery codes and persists `profile.private.data.mfa`.
- **NEW**: `POST /{username}/mfa/challenge` — re-trigger the SMS challenge for a pending MFA login. Authorization header is the `mfaToken`.
- **NEW**: `POST /{username}/mfa/verify` — verify the SMS code and release the Pryv access token stashed by `auth.login`. Authorization header is the `mfaToken`.
- **NEW**: `POST /{username}/mfa/deactivate` — disable MFA for the calling user. Personal access token required.
- **NEW**: `POST /{username}/mfa/recover` — disable MFA using a recovery code. Unauthenticated; body is `{ username, password, recoveryCode }`.
- **CHANGED**: `auth.login` — when the user has MFA active (`profile.private.data.mfa` set) and the server has MFA enabled, the login response is `{ mfaToken }` instead of `{ token, apiEndpoint, ... }`. The caller must follow up with `mfa.verify` to receive the real access token.
- **KEPT**: `system.deactivateMfa` (admin override) remains available alongside the new user-facing `mfa.deactivate`.
- **CONFIG**: new `services.mfa` block — `mode` (`disabled`/`challenge-verify`/`single`), `sms.endpoints.{challenge,verify,single}.{url,method,body,headers}`, `sessions.ttlSeconds`. Default `mode: disabled` — backwards-compatible; existing deployments see no behaviour change.

## Registration service merged into core (formerly service-register)

### Registration & user management
- **NEW**: `GET /reg/cores?username=X|email=X` — core discovery endpoint. Returns `{ core: { url } }` for the core hosting the given user. Single-instance always returns self.
- **NEW**: `GET /system/admin/users` — list all registered users (admin-key protected). Returns `{ users: [{ username, id, email, language }] }`.
- **NEW**: `POST /system/users/validate` — pre-registration validation with unique field reservation.
- **NEW**: `PUT /system/users` — system-level user field update (indexed/unique fields in PlatformDB).
- **NEW**: `DELETE /system/users/:username?onlyReg=true&dryRun=true` — system-level platform deletion with dry-run support.
- **CHANGED**: Registration (`POST /users`, `POST /reg/user`) now validates locally via PlatformDB instead of forwarding to external service-register.
- **CHANGED**: `GET /reg/:username/check_username` and `GET /reg/:email/check_email` routes are now always available (previously DNS-less only).

### Multi-core deployment
- **NEW**: `core.id` config — core identity for multi-core deployments (FQDN = `{core.id}.{dns.domain}`).
- **NEW**: `GET /system/admin/cores` — list all cores with user counts.
- **NEW**: `GET /reg/hostings` — regions/zones/hostings hierarchy with core availability.
- **NEW**: `/reg/access` REDIRECTED status — auth page redirects to user's home core.
- **NEW**: rqlite process management in master.js — auto-starts rqlited for multi-core PlatformDB.

### DNS server
- **NEW**: Optional embedded DNS server (`dns.active: true`) for resolving `{username}.{domain}` to core IPs.
- **NEW**: `POST /reg/records` — admin endpoint for runtime DNS entry updates (e.g. ACME challenges).

### Service info & apps
- **NEW**: `GET /:username/service/infos` — backward-compatible alias for `service/info`.
- **NEW**: `GET /apps`, `GET /apps/:appid` — config-based application listing.
- **NEW**: `POST /access/invitationtoken/check` — check invitation token validity.

### Legacy backward-compatible routes
- **NEW**: `GET /reg/:email/username` and `GET /reg/:email/uid` — email → username lookup.
- **NEW**: `GET /reg/:uid/server` (redirect) and `POST /reg/:uid/server` (JSON) — server discovery.
- **NEW**: `GET /reg/admin/users/:username` — individual user details.
- **NEW**: `GET /reg/admin/servers`, `GET /reg/admin/servers/:name/users`, `GET /reg/admin/servers/:src/rename/:dst` — core management.

### Invitations
- **NEW**: `GET /reg/admin/invitations` — list all invitation tokens.
- **NEW**: `GET /reg/admin/invitations/post?count=N` — generate new invitation tokens.
- **CHANGED**: Invitation tokens stored in PlatformDB instead of static config. Config `invitationTokens` seeds PlatformDB on first boot. Tokens consumed on successful registration.

### Removed
- **REMOVED**: External service-register dependency — all registration logic is self-contained in the core binary.

## Consolidated master process (single Docker image)

- **CHANGED**: Socket.IO connections now use WebSocket transport only when running in cluster mode. HTTP long-polling fallback is no longer available in clustered deployments. Single-process mode (development, tests) is unaffected.
- **REMOVED**: Separate `pryvio/hfs` and `pryvio/preview` Docker images — all services now run in a single `pryvio/open-pryv.io` container via `node bin/master.js`.

## System streams refactor

- **REMOVED**: `:_system:helpers` stream and its children (`:_system:active`, `:_system:unique`) — these internal marker streams are no longer part of the system streams tree. Account field uniqueness and indexing are now enforced directly by the platform coordination layer.
- **No other API changes**: All other system stream IDs (`:_system:language`, `:system:email`, etc.) remain unchanged. Events, permissions, and stream queries work identically. *(Corrected 2026-09-15: this line originally also listed `:_system:email`, which has never been a valid id; on a default configuration the email field is `:system:email`. See the "Account-stream permissions: clearer error, corrected docs" entry, in the first release after 2.0.0-rc.17.)*

## Removed: `openSource:isActive` flag

- **REMOVED**: `openSource:isActive` configuration key — no longer recognized. All features (webhooks, HFS/series events, distributed cache sync, registration email check) are now always enabled regardless of deployment mode.

## Removed deprecated features from v1

### Stream ID prefix backward compatibility
- **REMOVED**: The old dot-prefix (`.`) notation for system stream IDs is no longer accepted or returned. Use the standard prefixes (`:_system:` for private, `:system:` for custom) exclusively.
- **REMOVED**: The `disable-backward-compatibility-prefix` HTTP header is no longer supported (no longer needed since prefix conversion is removed).

### Deprecated endpoint `/register/create-user`
- **REMOVED**: `POST /register/create-user` endpoint. Use `POST /system/create-user` instead.

### `streamId` (singular) backward compatibility
- **REMOVED**: Events no longer return `streamId` (singular). Only `streamIds` (array) is returned.
- **REMOVED**: Event creation/update no longer accepts `streamId`. Use `streamIds: [...]` instead.

### Tags backward compatibility
- **REMOVED**: `tags` property on events (input and output). Tags were previously converted to prefixed streamIds.
- **REMOVED**: `tags` query parameter for events.get.
- **REMOVED**: Tag-based access permissions (`{ tag: ..., level: ... }`).

### Final cleanup
- **REMOVED**: `/service/infos` endpoint (use `/service/info` instead).

### FollowedSlices
- **REMOVED**: FollowedSlices feature — API methods (`followedSlices.create`, `followedSlices.get`, `followedSlices.delete`), routes, and storage backends have been fully removed.
