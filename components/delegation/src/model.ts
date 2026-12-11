/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account-delegation plugin: data model (TypeScript types only).
 *
 * These types describe the anchor (B-side, controlled account) and mirror
 * (A-side, delegate account) records plus the `clientData.delegation`
 * payload the plugin stamps onto its managed accesses. They carry no runtime
 * behaviour: pure shape declarations shared across the plugin and its
 * consumers.
 */

/** Relationship lifecycle status. Mirrors constants.STATUS values. */
type DelegationStatus = 'invite' | 'active' | 'stale';

/**
 * How the relationship was made. Mirrors constants.ORIGIN values: `created`
 * when the delegate created the controlled account (active at birth),
 * `attached` when the account asked an existing delegate (the invite
 * handshake). Set by the plugin when the relationship is made, never by a
 * client. Absent on records written before it was stored: see `originOf`.
 */
type DelegationOrigin = 'created' | 'attached';

/** Reference to a delegate account (the account controlling another one). */
type DelegateRef = {
  username: string;
  hostSlug: string;
  /**
   * The delegate account's id, recorded on the anchor when it is known (the
   * delegate's core reports it at accept or account creation; a same-core
   * request knows it from the start). A username can be freed and taken
   * again: the id is what tells the account the relationship was opened with
   * from a later one of the same name. Absent on anchors written before it was
   * recorded, and never stamped into a marker access.
   */
  userId?: string;
};

/** Reference to a controlled account, as the delegate's mirror records it. */
type ControlledRef = {
  username: string;
  hostSlug: string;
};

/**
 * B-side anchor content, stored on the controlled account. One anchor per
 * delegate controlling the account. `notifyApiEndpoint` is a credential: stored
 * sealed (see recordSeal.ts), clear in this type.
 */
type AnchorContent = {
  relId: string;
  delegate: DelegateRef;
  status: DelegationStatus;
  origin?: DelegationOrigin;
  requestedAt: number;
  activatedAt?: number;
  notifyApiEndpoint?: string;
  controlAccessId?: string;
  patAccessId?: string;
  lastTokenIssuedAt?: number;
  /**
   * When the delegate's side last confirmed it still holds the relationship
   * (unix seconds, server written; see `verify.ts`). Absent: never confirmed.
   */
  delegateVerifiedAt?: number;
  /** When a pending invite expires (unix seconds); meaningful while `invite` only. See `inviteExpiresAt`. */
  expiresAt?: number;
  /**
   * What the relationship was requested for, when not the owner's own choice
   * (`account-transfer`: requested on the owner's behalf for a transfer of the
   * account; its accept is checked by the host, see `acceptCheck`).
   */
  purpose?: string;
};

/**
 * A-side mirror content, stored on the delegate's account. One mirror per
 * account this one controls. `capabilityUrl` and `controlApiEndpoint`
 * are credentials: stored sealed (see recordSeal.ts), clear in this type.
 */
type MirrorContent = {
  relId: string;
  controlled: ControlledRef;
  status: DelegationStatus;
  origin?: DelegationOrigin;
  capabilityUrl?: string;
  controlApiEndpoint?: string;
  requestedAt?: number;
  activatedAt?: number;
  /** When a pending invite expires (unix seconds); meaningful while `invite` only. See `inviteExpiresAt`. */
  expiresAt?: number;
  /**
   * When the controlled account's side last confirmed the relationship
   * active (unix seconds, server written). Absent: never confirmed.
   */
  controlledVerifiedAt?: number;
};

/**
 * The `clientData.delegation` payload the plugin stamps onto managed accesses,
 * discriminated by `kind` (see constants.CLIENTDATA_KIND).
 */
type ClientDataDelegation =
  | { kind: 'control'; relId: string; delegate?: DelegateRef }
  | { kind: 'delegate-pat'; relId: string; delegate?: DelegateRef }
  | { kind: 'invite-capability'; relId: string }
  | { kind: 'notify'; relId: string }
  // Stamped on an access granted with a delegation-derived access (lineage).
  | { kind: 'delegated-child'; relId: string; delegate?: DelegateRef; viaAccessId?: string };

export type {
  DelegationStatus,
  DelegationOrigin,
  DelegateRef,
  ControlledRef,
  AnchorContent,
  MirrorContent,
  ClientDataDelegation,
};
