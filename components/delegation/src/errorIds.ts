/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account-delegation plugin: typed error-id catalogue.
 *
 * Stable, kebab-case `error.id` strings the plugin emits via Pryv API error
 * responses. Clients can pattern-match on these strings to drive per-outcome
 * UX without parsing English `error.message`.
 *
 * Naming convention: `delegation-<subject>-<state>`. This set is the
 * authoritative catalogue: every new error.id the plugin introduces should
 * land here first and be referenced everywhere else via
 * `DelegationErrorIds.<NAME>`. (Account creation also answers some
 * registration ids as they are, e.g. `item-already-exists`, see
 * createAccount.ts.)
 */

const DelegationErrorIds = {
  // --- Guard hooks ---

  // User code attempted to write under the `clientData.delegation` namespace
  // via the api-server accesses.create / accesses.update routes. That
  // namespace is plugin-owned end-to-end; the plugin populates it via the
  // data-access layer during the delegation handshake. Allowing user-supplied
  // values would let a malicious app forge a delegation marker on its own
  // access, bypassing the handshake entirely. Reject up-front.
  CLIENTDATA_FORBIDDEN: 'delegation-clientdata-forbidden',

  // Lifecycle protection: a plugin-owned marker access (one carrying a
  // `clientData.delegation` marker other than `delegated-child`) or an event
  // living in the `:_delegation:*` namespace may not be deleted or updated via
  // the generic accesses.* / events.* APIs by ANY token. The plugin owns these resources and manages their lifecycle
  // itself; removing or mutating one out of band would silently break an
  // active delegation relationship.
  MANAGED_RESOURCE: 'delegation-managed-resource',

  // Namespace stream create/delete/write protection. The whole
  // `:_delegation:*` stream namespace is plugin-managed and auto-provisioned;
  // user code may neither create, delete, nor write events into it.
  RESERVED_STREAM: 'delegation-reserved-stream',

  // accesses.create / accesses.update named a permission inside the
  // plugin-internal subtree (`:_delegation:_internal`), whatever the caller
  // (a personal access included): only the plugin holds those streams, and no
  // permission ever shows them. Answered 403 `forbidden` with this `data.id`.
  PROTECTED_STREAM_GRANT: 'delegation-protected-stream-grant',

  // --- Handshake / lifecycle ---

  // The delegate username supplied for a delegation request (or the username
  // of an account to create) is missing, or does not resolve to a known
  // account.
  UNKNOWN_USERNAME: 'delegation-unknown-username',
  // An account may not delegate to (or be controlled by) itself.
  SELF_NOT_ALLOWED: 'delegation-self-not-allowed',
  // The delegate identity supplied on an accept response does not match the one
  // recorded on the controlled account's anchor for that relationship.
  DELEGATE_MISMATCH: 'delegation-delegate-mismatch',
  // A delegation relationship for this pair already exists.
  ALREADY_EXISTS: 'delegation-already-exists',
  // Delivery of a delegation message to the counterparty core failed.
  DELIVERY_FAILED: 'delegation-delivery-failed',
  // The operation requires a direct login to the account (a personal token
  // carrying no delegation marker), not a delegated session: detaching a
  // delegate, cancelling an invite, changing the account's MFA.
  GENUINE_LOGIN_REQUIRED: 'delegation-genuine-login-required',
  // The referenced delegation relationship / resource was not found.
  NOT_FOUND: 'delegation-not-found',
  // The delegation invite has expired.
  INVITE_EXPIRED: 'delegation-invite-expired',
  // The delegation relationship exists but is not in the active state.
  NOT_ACTIVE: 'delegation-not-active',
  // The requested username for a created delegate account is already taken
  // (or reserved, as the public registration refuses it).
  USERNAME_TAKEN: 'delegation-username-taken',
  // The requested username for a created delegate account does not follow
  // the registration rules (5 to 60 lowercase letters, digits and `-`, not
  // starting nor ending with `-`).
  INVALID_USERNAME: 'delegation-invalid-username',
  // The counterparty core could not be resolved / is unknown to this platform.
  UNKNOWN_CORE: 'delegation-unknown-core',
  // Creation of the delegate account / relationship failed.
  CREATION_FAILED: 'delegation-creation-failed',
  // The operation requires a personal token (provably present + authenticated
  // user) but was attempted with an app / shared token. Not emitted at
  // present: those refusals answer the generic `forbidden`.
  PERSONAL_TOKEN_REQUIRED: 'delegation-personal-token-required',
  // A local mirror-dismissal (Dismiss) was attempted on a mirror that is not in
  // the `stale` state. Only a stale mirror is locally deletable housekeeping; a
  // live (invite/active) relationship must not be dropped from the delegate's
  // view this way.
  MIRROR_NOT_STALE: 'delegation-mirror-not-stale',
  // A token obtained through a delegation (the delegate token, or an access
  // granted with it) tried to create a durable grant through a path that does
  // not record the delegation (OAuth2 consent, CMC data grants and offers). Only the
  // account owner may do so, until those paths carry the lineage marker.
  GRANT_REQUIRES_OWNER: 'delegation-grant-requires-owner',
  // detachDelegate's `keepAccessIds` is not a list of strings, or names an
  // access that is not a consent grant given through the relationship being
  // removed, or one by an id that is not its current one (`data.currentSerial`
  // then). The whole call is refused before anything is written.
  INVALID_KEEP_LIST: 'delegation-invalid-keep-list',
  // A delegated session (a personal token carrying a delegation marker, such
  // as a delegate token) tried to act as a delegate of ANOTHER account: obtain
  // a delegate token for it, accept its invite, or create an account it would
  // control. Control does not pass along: those acts need a sign-in of the
  // account itself.
  CHAIN_NOT_ALLOWED: 'delegation-chain-not-allowed',
  // An account holds as many pending invites as it may: as a delegate
  // (`data.side: 'received'`, it must answer some first) or as the account
  // asking (`data.side: 'sent'`, it must cancel some first).
  TOO_MANY_PENDING_INVITES: 'delegation-too-many-pending-invites',
  // An account created as many controlled accounts in a day as it may
  // (`delegations.createAccount`; 429 with Retry-After).
  TOO_MANY_ACCOUNTS_CREATED: 'delegation-too-many-accounts-created',
} as const;

type DelegationErrorId = (typeof DelegationErrorIds)[keyof typeof DelegationErrorIds];

export { DelegationErrorIds };
export type { DelegationErrorId };
