/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
/**
 * Account-delegation plugin: public entry point. Re-exports the namespace
 * constants, the typed error-id catalogue, the guard-hook factories, the
 * record store and seal, and the handshake, token, teardown and
 * account-creation orchestration.
 */

import * as constants from './constants.ts';
import * as hooks from './hooks.ts';
import * as errorIds from './errorIds.ts';
import * as store from './store.ts';
import * as attach from './attach.ts';
import * as patMint from './patMint.ts';
import * as detach from './detach.ts';
import * as createAccountMod from './createAccount.ts';
import * as recordSeal from './recordSeal.ts';
import * as recordWalk from './recordWalk.ts';
import * as verify from './verify.ts';

export { constants, hooks, errorIds, store, attach, patMint, detach, createAccountMod as createAccount, recordSeal, recordWalk, verify };

// Whether the account behind a delegate's name still holds the relationship.
export const { verifyDelegate, mirrorStatusAnswer } = verify;

// The seal of the records' credentials, set by the host once per process.
export const { configureRecordSeal } = recordSeal;

// Handshake orchestration at top-level for api-server integration.
export const {
  DelegationError,
  requestAttach,
  handleSystemInvite,
  acceptAttach,
  handleAcceptResponse,
  handleAcceptComplete,
  refuseAttach,
  handleRefuseResponse,
  cancelInvite,
  listDelegates,
  listControlled,
} = attach;

// Delegate PAT mint (B-side) + getToken wrapper (A-side).
export const {
  handleIssueToken,
  getToken,
} = patMint;

// Authoritative teardown (B-side) and its release on the delegate account's
// deletion, the retirement of a relationship whose delegate is found gone,
// the genuine-login gate predicate, the A-side detach-notify handler, and
// local stale-mirror dismissal.
export const {
  isGenuineLoginAccess,
  detachDelegate,
  releaseRelationship,
  retireRelationship,
  handleDetachNotify,
  dismissControlledMirror,
} = detach;

// Create-from-delegate: A-side orchestration + target-core account provisioning.
export const {
  createAccount: createControlledAccount,
  handleSystemCreateAccount,
  handleUndoCreation,
} = createAccountMod;

export const DelegationErrorIds = errorIds.DelegationErrorIds;

// Hook factories at top-level for api-server integration.
export const {
  isPluginOwnedMarker,
  createAccessCreateForgePreventionHook,
  createAccessUpdateForgePreventionHook,
  createAccessCreateLineageHook,
  createDelegatedGrantGuardHook,
  isDelegationDerivedAccess,
  lineageOf,
  createAccessesDeleteGuardHook,
  createAccessesUpdateGuardHook,
  createAccessesUpdateMarkerPreserveHook,
  createStreamCreateReservedRootHook,
  createStreamUpdateReservedRootHook,
  createStreamDeleteReservedRootHook,
  createEventsWriteGuardHook,
  createEventsDeleteGuardHook,
  createEventsUpdateGuardHook,
  createEventsGetInternalGuardHook,
  createEventGetOneInternalGuardHook,
  createStreamsGetInternalGuardHook,
} = hooks;

// Flat constants re-exports for convenience.
export const {
  NS,
  NS_INTERNAL,
  RESERVED_PARENT_STREAM_IDS,
  delegatesStreamId,
  controlledStreamId,
  isDelegationStreamId,
  isDelegationInternalStreamId,
  ET_PREFIX,
  ET_ANCHOR,
  ET_MIRROR,
  ALL_EVENT_TYPES,
  isDelegationEventType,
  CLIENTDATA_KIND,
  STATUS,
  DELEGATE_APP_ID_PREFIX,
  isReservedAppId,
} = constants;
