/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — public entry point. Re-exports namespace constants, slug
 * helpers, content validators, write-hook factories, auto-provisioning.
 */

const constants = require('./constants.ts');
const slug = require('./slug.ts');
const validators = require('./validators.ts');
const hooks = require('./hooks.ts');
const provisioning = require('./provisioning.ts');
const reservedParents = require('./reservedParents.ts');
const outbound = require('./outbound.ts');
const capability = require('./capability.ts');
const acceptOrchestration = require('./acceptOrchestration.ts');
const handleAccept = require('./handleAccept.ts');
const dispatch = require('./dispatch.ts');
const chatOrchestration = require('./chatOrchestration.ts');
const capabilityMintHook = require('./capabilityMintHook.ts');
const inboxWriteHook = require('./inboxWriteHook.ts');
const cmcAcceptAccessGate = require('./cmcAcceptAccessGate.ts');
const handleSystem = require('./handleSystem.ts');
const handleChat = require('./handleChat.ts');
const handleRevoke = require('./handleRevoke.ts');
const handleInvalidateLink = require('./handleInvalidateLink.ts');
const retryQueue = require('./retryQueue.ts');
const handleIncomingAccept = require('./handleIncomingAccept.ts');
const handleIncomingRevoke = require('./handleIncomingRevoke.ts');
const anchorStreams = require('./anchorStreams.ts');
const accessesUpdateHook = require('./accessesUpdateHook.ts');
const accessesDeleteHook = require('./accessesDeleteHook.ts');
const retryScheduler = require('./retryScheduler.ts');
const bootRetryLoop = require('./bootRetryLoop.ts');
const mallAccessesAdapter = require('./mallAccessesAdapter.ts');
const errorIds = require('./errorIds.ts');
const capabilityResponseHook = require('./capabilityResponseHook.ts');
const credentialScrub = require('./credentialScrub.ts');
const legacyCollectorScrub = require('./legacyCollectorScrub.ts');
const legacyCollectorRun = require('./legacyCollectorRun.ts');
const credentialStashHook = require('./credentialStashHook.ts');
const acceptServerOwnedFieldsHook = require('./acceptServerOwnedFieldsHook.ts');
const acceptWithdrawal = require('./acceptWithdrawal.ts');
const handleMemberAccess = require('./handleMemberAccess.ts');
const memberAccessHooks = require('./memberAccessHooks.ts');
const memberMintRegistry = require('./memberMintRegistry.ts');
const memberLedger = require('./memberLedger.ts');
const handleMemberRevoke = require('./handleMemberRevoke.ts');
const memberSweep = require('./memberSweep.ts');
const accountWriteGuard = require('./accountWriteGuard.ts');
const replacedGrants = require('./replacedGrants.ts');
const relationshipRecord = require('./relationshipRecord.ts');
const memberPseudonym = require('./memberPseudonym.ts');
const peerHostGate = require('./peerHostGate.ts');

export {
  constants, slug, validators, hooks, provisioning, reservedParents,
  outbound, capability, acceptOrchestration, handleAccept, dispatch,
  chatOrchestration, capabilityMintHook, inboxWriteHook,
  handleSystem, handleChat, handleRevoke, handleInvalidateLink, retryQueue, handleIncomingAccept,
  handleIncomingRevoke,
  anchorStreams, accessesUpdateHook, accessesDeleteHook, retryScheduler, bootRetryLoop,
  mallAccessesAdapter, errorIds, capabilityResponseHook, credentialScrub, legacyCollectorScrub, legacyCollectorRun,
  credentialStashHook, acceptServerOwnedFieldsHook, acceptWithdrawal,
  handleMemberAccess, memberAccessHooks, memberMintRegistry, memberLedger,
  handleMemberRevoke, memberSweep, replacedGrants, relationshipRecord, memberPseudonym, peerHostGate,
};
// Group accounts: the mint's write-time gate and server-owned-fields hooks,
// the registry (per-membership budgets + in-flight locks) and its config
// reader, the mint's config reader, the sweep entry points.
export const { createMemberAccessGateHook, createMemberAccessServerOwnedFieldsHook } = memberAccessHooks;
export const { createMemberMintRegistry, memberMintLimitsFromConfig, settleMemberMint } = memberMintRegistry;
export const { memberAccessOptionsFromConfig } = handleMemberAccess;
export const { createMemberSweep } = memberSweep;
export const CmcErrorIds = errorIds.CmcErrorIds;
export const { createCapabilityResponseHook } = capabilityResponseHook;

// Federation primitives made available at the top level for sibling plugins
// that reuse the cross-core plumbing (delivery + capability lifecycle) without
// touching the consent-relationship handlers. These are pure re-exports — no
// logic change to the modules themselves.
export const { postToPeer, isRetryableFailure, parseApiEndpoint, stripCredentials } = outbound;
// Token removal from a record's content, shared by the dispatch loop and the
// operator scrub tool (bin/cmc-scrub-credentials.js).
export const { hasCredential, scrubCredentials, takeCredentials, restoreCredentials } = credentialScrub;
// Pre-persist strip: takes the token out of a lifecycle record before it is
// stored, and carries it on context.cmc.credentials for the dispatch loop.
export const { createCredentialStashHook } = credentialStashHook;
// The server-owned fields of a consent accept (`approvedBy`, `ownerConfirmedAt`,
// `withdrawal`): dropped from a client create (`approvedBy` then stamped from
// the writing access), kept from the stored event on a client update.
export const { createAcceptStampingHook, createAcceptPreserveHook, preserveServerOwnedContent } = acceptServerOwnedFieldsHook;
// The `withdrawal` marker a teardown path writes on the person's accept event.
export const { stampWithdrawalOnAccept } = acceptWithdrawal;
export const { mintCapability, gcCapability } = capability;

export const { createAccessesUpdatePostHook, createStreamDeleteNarrowing, runWithSuppression } = accessesUpdateHook;
export const { createAccessesDeletePostHook } = accessesDeleteHook;
// The mall handed to the background work (dispatch, retry loop, sweeps,
// post-hooks): no create or update for an account that is gone.
export const { guardAccountWrites, isAccountGoneError } = accountWriteGuard;
export const { RetryScheduler } = retryScheduler;
export const { startRetryLoopIfEnabled } = bootRetryLoop;
// The seal of the retry queue's stored credentials, set by the host at start.
export const { configureCredentialSeal: configureRetryCredentialSeal } = retryQueue;
export const { createMallAccessesAdapter } = mallAccessesAdapter;

export const { createCapabilityMintHook, createCapabilityPostCreateHook } = capabilityMintHook;
export const { createInboxWriteHook } = inboxWriteHook;
// `cmc.allowedPeerHosts` on what a counterparty writes or creates here.
export const { createPeerHostGateHook, createPeerHostAccessGateHook } = peerHostGate;
export const { createCmcAcceptAccessGateHook, createCmcRevokeAccessGateHook, GATED_EVENT_TYPES } = cmcAcceptAccessGate;

export const { createDispatchMiddleware } = dispatch;

// Hook factories at top-level for api-server integration.
export const {
  createCmcContentValidationHook,
  createMembershipOfferHook,
  createMemberRevokeWriteGuardHook,
  createAccessUpdateStampGuardHook,
  createStreamCreateReservedRootHook,
  createStreamUpdateReservedRootHook,
  createStreamDeleteReservedRootHook,
  isReservedParentId,
  createEnsureReservedParentsHook,
  createEnsureAcceptScopeHook,
  createCounterpartyFromStampingHook,
  createChatServerOwnedFieldsHook,
  chatEventForReader,
  createCounterpartyFeatureGateHook,
  createEventUpdateGuardHook,
  createEventDeleteGuardHook,
  createInternalWriteGuardHook,
  createAccessCreateForgePreventionHook,
  createAccessInternalPermissionsGuardHook,
  createAccessUpdateForgePreventionHook,
  createAccessProvisionAppScopeHook,
  extractAppScopeLeavesToProvision,
  createEventsGetInternalGuardHook,
  createEventGetOneInternalGuardHook,
  createStreamsGetInternalGuardHook,
} = hooks;

// Provisioning at top-level for users/repository.ts integration.
export const {
  provisionUserStreams,
  RESERVED_TREE,
} = provisioning;
// The reserved parents found missing on a create: recreated, then the create
// is tried once more (streams.create in api-server, the plugin's own creates).
// Found missing where events name them (events.create / update / get):
// recreated, then looked up again (reservedStreamRecovery).
export const {
  recreateReservedParents,
  createUnderReservedParent,
  reservedStreamRecovery,
  missingReservedParent,
  isReservedTreeStreamId,
} = reservedParents;

// Flat constants re-exports for convenience.
export const {
  NS,
  NS_INBOX,
  NS_APPS,
  NS_INTERNAL,
  NS_INTERNAL_RETRIES,
  RESERVED_PARENT_STREAM_IDS,
  USER_CREATABLE_PARENT_STREAM_ID,
  APP_RESERVED_SEGMENTS,
  chatsParentUnder,
  chatStreamUnder,
  collectorsParentUnder,
  collectorStreamUnder,
  offerStreamIdFor,
  responsesStreamIdFor,
  canonicalLocalStreamId,
  isCmcStreamId,
  isAppNestedPluginStream,
  isUserCreatableStreamId,
  isPluginManagedStreamId,
  isCmcInternalStreamId,
  getAppCode,
  ET_REQUEST,
  ET_ACCEPT,
  ET_REFUSE,
  ET_REVOKE,
  ET_CHAT,
  ET_SYSTEM_ALERT,
  ET_SYSTEM_ACK,
  ET_SYSTEM_SCOPE_REQUEST,
  ET_SYSTEM_SCOPE_UPDATE,
  ET_RETRY,
  ET_INVALIDATE_LINK,
  ET_RELATIONSHIP,
  ET_MEMBER_ACCESS,
  ET_MEMBER_REVOKE,
  ET_MEMBER_LEDGER,
  ROLE_COUNTERPARTY,
  ROLE_MEMBER,
  ROLE_MEMBER_CHILD,
  RELATIONSHIP_ROLES,
  NS_INTERNAL_MEMBERS,
  EVENT_TYPES_LIFECYCLE,
  EVENT_TYPES_CHAT,
  EVENT_TYPES_SYSTEM,
  EVENT_TYPES_CAPABILITY,
  ALL_EVENT_TYPES,
} = constants;
