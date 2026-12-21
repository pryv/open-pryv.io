/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Content validators for cmc/* event types.
 *
 * Each per-type validator returns { valid: boolean, errors: string[] }.
 * `validate(eventType, content)` dispatches by type and is what the
 * events.create write-hook calls.
 *
 * Validators check the shape the writer gives (an app, a peer's core, or
 * the plugin for the server-written types). The fields the plugin stamps
 * on a trigger (status, failure, capabilityUrl, etc.) are NOT validated
 * here: they are added by the plugin after the trigger lands.
 *
 * Kept hand-rolled rather than pulling in a JSON-schema library: the
 * shapes are small and stable, and we want the error messages to be
 * pryv-flavoured (errorId tokens) rather than ajv/z-schema generic.
 */

const C = require('./constants.ts');
// Permission-lexicon single point: validators accept the FULL
// accesses.create grammar (stream AND feature permissions).
const permissionSet = require('business/src/accesses/permissionSet.ts');
// The platform's table of hidden regions (this plugin's internal subtree and
// account delegation's): no permission on one is ever granted, by an offer,
// a scope request or a scope update either (they mint grants storage-direct,
// not through accesses.create).
const { isHiddenStreamId } = require('business/src/streams/hiddenRegions.ts') as typeof import('business/src/streams/hiddenRegions.ts');

/** The entries of `permissions` naming a stream of a hidden region, as validation errors under `path`. */
function hiddenPermissionErrors (path: string, permissions: unknown): string[] {
  if (!Array.isArray(permissions)) return [];
  return permissions
    .filter((p) => isPlainObject(p) && isHiddenStreamId(p.streamId))
    .map((p) => path + ': ' + (p as { streamId: string }).streamId + ' is a hidden stream of the platform and cannot be granted');
}
const { canonicalStreamId } = require('mall/src/helpers/storeDataUtils.ts');

type ValidationResult = { valid: boolean; errors: string[] };

const SYSTEM_ALERT_LEVELS = new Set(['info', 'warning', 'critical']);

function ok (): ValidationResult {
  return { valid: true, errors: [] };
}

function fail (...errors: string[]): ValidationResult {
  return { valid: false, errors };
}

function isPlainObject (v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function isLocalizableText (v: unknown): boolean {
  // { en: 'hello', fr: 'bonjour' }: at least one non-empty string value,
  // all keys 2-3 char lowercase, all values strings.
  if (!isPlainObject(v)) return false;
  const entries = Object.entries(v);
  if (entries.length === 0) return false;
  for (const [k, val] of entries) {
    if (typeof k !== 'string' || !/^[a-z]{2,3}$/.test(k)) return false;
    if (typeof val !== 'string') return false;
  }
  return true;
}

/**
 * `knownFeaturesOnly`: refuse a feature permission whose name is not in the closed set.
 * `boundRequesterMeta`: refuse an offer whose `requesterMeta` is larger than the bounds below.
 */
type ValidateOptions = { knownFeaturesOnly?: boolean; boundRequesterMeta?: boolean };

/**
 * The largest strings of an offer's `requesterMeta`, in characters. It is copied to
 * every account the invite is sent to and shown to the person asked; an OAuth offer
 * also travels in a URL, within the 8 KB the authorization endpoint accepts.
 */
const REQUESTER_META_MAX_LENGTHS: Record<string, number> = { displayName: 200, appId: 200, appUrl: 2048, username: 200, host: 253 };
const REQUESTER_META_OTHER_MAX_LENGTH = 1000;
const REQUESTER_META_MAX_BYTES = 8 * 1024;

function requesterMetaBoundErrors (meta: Record<string, unknown>): string[] {
  const bytes = Buffer.byteLength(JSON.stringify(meta), 'utf8');
  if (bytes > REQUESTER_META_MAX_BYTES) return [`content.requesterMeta: must be at most ${REQUESTER_META_MAX_BYTES} bytes of JSON`];
  const errors: string[] = [];
  const visit = (value: unknown, path: string, key: string): void => {
    if (typeof value === 'string') {
      const max = Object.prototype.hasOwnProperty.call(REQUESTER_META_MAX_LENGTHS, key) ? REQUESTER_META_MAX_LENGTHS[key] : REQUESTER_META_OTHER_MAX_LENGTH;
      if (value.length > max) errors.push(`${path}: must be at most ${max} characters`);
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => visit(v, path + '[' + i + ']', key));
    } else if (isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) visit(v, path + '.' + k, k);
    }
  };
  visit(meta, 'content.requesterMeta', '');
  return errors;
}

function isPermissionArray (v: unknown, opts?: ValidateOptions): { ok: boolean; reason?: string } {
  if (!Array.isArray(v)) return { ok: false, reason: 'must be an array' };
  if (v.length === 0) return { ok: false, reason: 'must not be empty' };
  try {
    permissionSet.normalizePermissions(v, { knownFeaturesOnly: opts?.knownFeaturesOnly === true });
  } catch (e: unknown) {
    return { ok: false, reason: (e as Error).message };
  }
  return { ok: true };
}

function checkLocalizable (errors: string[], path: string, v: unknown, optional = false): void {
  if (v == null) {
    if (!optional) errors.push(`${path}: required`);
    return;
  }
  if (!isLocalizableText(v)) {
    errors.push(`${path}: must be a localizable-text object (lang→string map, non-empty)`);
  }
}

// --- Per-event-type validators ---

/**
 * With `opts.knownFeaturesOnly`, an unknown feature permission name in
 * `request.permissions` is refused. The write hook sets it for the
 * requester's own write; an offer a peer delivers to the inbox is judged
 * without it (an older requester core may still send such a name).
 */
function validateRequest (content: unknown, opts?: ValidateOptions): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];

  // to: required, string-or-null
  if (!(content.to === null || typeof content.to === 'string')) {
    errors.push('content.to: must be a string or null');
  }

  // capabilityRequested: optional, boolean
  if (content.capabilityRequested != null && typeof content.capabilityRequested !== 'boolean') {
    errors.push('content.capabilityRequested: must be a boolean if present');
  }

  // request: required, object with title/description/consent/permissions
  if (!isPlainObject(content.request)) {
    errors.push('content.request: must be an object');
  } else {
    const r = content.request;
    checkLocalizable(errors, 'content.request.title', r.title);
    checkLocalizable(errors, 'content.request.description', r.description);
    checkLocalizable(errors, 'content.request.consent', r.consent);

    const permCheck = isPermissionArray(r.permissions, opts);
    if (!permCheck.ok) errors.push(`content.request.permissions: ${permCheck.reason}`);
    // A membership offer is judged by its own, stricter rule (the offer hook,
    // `cmc-membership-permissions-invalid`).
    else if (r.membership !== true) {
      errors.push(...offerPermissionViolations(r.permissions));
      // The accept refuses an offer carrying an exclusion mask (an offer
      // grants positive access only): refused here too, so the requester
      // learns it at write rather than from every accept.
      for (const p of r.permissions as unknown[]) {
        if (isPlainObject(p) && p.level === 'none') {
          errors.push('content.request.permissions: ' + String(p.streamId) + ' has level none; an offer grants positive access only');
        }
      }
    }

    if (r.features != null) {
      if (!isPlainObject(r.features)) {
        errors.push('content.request.features: must be an object if present');
      } else {
        if (r.features.chat != null && typeof r.features.chat !== 'boolean') {
          errors.push('content.request.features.chat: must be a boolean if present');
        }
        if (r.features.systemMessaging != null && typeof r.features.systemMessaging !== 'boolean') {
          errors.push('content.request.features.systemMessaging: must be a boolean if present');
        }
        if (r.features.reach != null && typeof r.features.reach !== 'boolean') {
          errors.push('content.request.features.reach: must be a boolean if present');
        }
      }
    }

    if (r.expiresAt != null && typeof r.expiresAt !== 'number') {
      errors.push('content.request.expiresAt: must be a number (unix timestamp) if present');
    }

    if (r.allowUserChoice != null && typeof r.allowUserChoice !== 'boolean') {
      errors.push('content.request.allowUserChoice: must be a boolean if present');
    }

    if (r.membership != null && typeof r.membership !== 'boolean') {
      errors.push('content.request.membership: must be a boolean if present');
    }

    errors.push(...verifiedEmailOfferViolations(r));
  }

  // requesterMeta: optional, object
  if (content.requesterMeta != null) {
    if (!isPlainObject(content.requesterMeta)) {
      errors.push('content.requesterMeta: must be an object if present');
    } else {
      const m = content.requesterMeta;
      if (m.displayName != null && typeof m.displayName !== 'string') {
        errors.push('content.requesterMeta.displayName: must be a string if present');
      }
      if (m.appId != null && typeof m.appId !== 'string') {
        errors.push('content.requesterMeta.appId: must be a string if present');
      }
      if (m.appUrl != null && typeof m.appUrl !== 'string') {
        errors.push('content.requesterMeta.appUrl: must be a string if present');
      }
      if (opts?.boundRequesterMeta === true) errors.push(...requesterMetaBoundErrors(m));
    }
  }

  return errors.length === 0 ? ok() : fail(...errors);
}

function validateAccept (content: unknown): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];

  // consent/accept-cmc has TWO shapes:
  //   A. LOCAL TRIGGER: written by the accepter's app to their own
  //      :_cmc:apps:<app>:* stream to start the accept flow. Required:
  //      capabilityUrl. Optional: accessName, extra.
  //   B. PEER-DELIVERED: written by the accepter's plugin to the
  //      requester's :_cmc:_internal:responses:<capId> stream (through
  //      the capability). Required: grantedAccess.apiEndpoint; a content
  //      carrying only `from` ({username, host}) passes too. A peer
  //      cannot write an accept on the requester's :_cmc:inbox (the copy
  //      there is written by the requester's own core).
  //
  // The shape is disambiguated by which fields are present. Strict
  // schema would split this into two event types; kept as one for v1
  // wire-compat. Either shape passes; arbitrary extras outside the
  // two field-sets pass too (the dispatch ignores them).
  const hasCapabilityUrl = typeof content.capabilityUrl === 'string' && content.capabilityUrl.length > 0;
  const hasGrantedAccess = isPlainObject(content.grantedAccess) &&
    typeof content.grantedAccess.apiEndpoint === 'string' &&
    content.grantedAccess.apiEndpoint.length > 0;
  const hasFromOnly = isPlainObject(content.from) &&
    typeof content.from.username === 'string' &&
    typeof content.from.host === 'string';

  if (!hasCapabilityUrl && !hasGrantedAccess && !hasFromOnly) {
    errors.push('content: must carry either capabilityUrl (local trigger) OR grantedAccess.apiEndpoint (peer-delivered)');
  }

  if (content.extra != null) {
    if (!isPlainObject(content.extra)) {
      errors.push('content.extra: must be an object if present');
    } else {
      if (content.extra.chat != null && typeof content.extra.chat !== 'boolean') {
        errors.push('content.extra.chat: must be a boolean if present');
      }
      if (content.extra.systemMessaging != null && typeof content.extra.systemMessaging !== 'boolean') {
        errors.push('content.extra.systemMessaging: must be a boolean if present');
      }
    }
  }

  if (content.accessName != null && typeof content.accessName !== 'string') {
    errors.push('content.accessName: must be a string if present');
  }

  // The features the accepter asks for. Shape only: they can only narrow the
  // offer, and the server resolves and stamps the relationship's value where
  // the offer is available (handleAccept / handleIncomingAccept).
  if (content.features != null) {
    if (!isPlainObject(content.features)) {
      errors.push('content.features: must be an object if present');
    } else {
      if (content.features.chat != null && typeof content.features.chat !== 'boolean') {
        errors.push('content.features.chat: must be a boolean if present');
      }
      if (content.features.systemMessaging != null && typeof content.features.systemMessaging !== 'boolean') {
        errors.push('content.features.systemMessaging: must be a boolean if present');
      }
      if (content.features.reach != null && typeof content.features.reach !== 'boolean') {
        errors.push('content.features.reach: must be a boolean if present');
      }
    }
  }

  // Optional consent downgrade: the accepter grants only a subset of
  // the offer's permissions. Shape-checked here; the ⊆-offer check
  // happens in handleAccept where the offer is available.
  if (content.grantedPermissions != null) {
    const permCheck = isPermissionArray(content.grantedPermissions);
    if (!permCheck.ok) errors.push(`content.grantedPermissions: ${permCheck.reason}`);
  }

  return errors.length === 0 ? ok() : fail(...errors);
}

function validateRefuse (content: unknown): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];

  if (typeof content.capabilityUrl !== 'string' || content.capabilityUrl.length === 0) {
    errors.push('content.capabilityUrl: required, must be a non-empty string');
  }

  if (content.reason != null) checkLocalizable(errors, 'content.reason', content.reason, true);

  return errors.length === 0 ? ok() : fail(...errors);
}

function validateRevoke (content: unknown): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];

  if (typeof content.accessId !== 'string' || content.accessId.length === 0) {
    errors.push('content.accessId: required, must be a non-empty string');
  }

  if (content.reason != null) checkLocalizable(errors, 'content.reason', content.reason, true);

  return errors.length === 0 ? ok() : fail(...errors);
}

function validateInvalidateLink (content: unknown): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];

  if (typeof content.capabilityId !== 'string' || content.capabilityId.length === 0) {
    errors.push('content.capabilityId: required, must be a non-empty string');
  }

  if (content.reason != null) checkLocalizable(errors, 'content.reason', content.reason, true);

  return errors.length === 0 ? ok() : fail(...errors);
}

function validateChat (content: unknown): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];

  if (typeof content.content !== 'string' || content.content.length === 0) {
    errors.push('content.content: required, must be a non-empty string');
  } else if (content.content.length > 10 * 1024) {
    errors.push('content.content: must be ≤ 10 KB');
  }

  return errors.length === 0 ? ok() : fail(...errors);
}

function validateSystemAlert (content: unknown): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];

  if (typeof content.level !== 'string' || !SYSTEM_ALERT_LEVELS.has(content.level)) {
    errors.push(
      `content.level: required, must be one of ${[...SYSTEM_ALERT_LEVELS].join(', ')}`
    );
  }

  checkLocalizable(errors, 'content.title', content.title);
  checkLocalizable(errors, 'content.body', content.body);

  if (content.ackRequired != null && typeof content.ackRequired !== 'boolean') {
    errors.push('content.ackRequired: must be a boolean if present');
  }
  if (content.ackId != null && typeof content.ackId !== 'string') {
    errors.push('content.ackId: must be a string if present');
  }

  return errors.length === 0 ? ok() : fail(...errors);
}

function validateSystemAck (content: unknown): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];

  if (typeof content.alertEventId !== 'string' || content.alertEventId.length === 0) {
    errors.push('content.alertEventId: required, must be a non-empty string');
  }
  if (typeof content.ackId !== 'string' || content.ackId.length === 0) {
    errors.push('content.ackId: required, must be a non-empty string');
  }

  return errors.length === 0 ? ok() : fail(...errors);
}

// `opts.knownFeaturesOnly` as for `validateRequest`: set by the write hook
// unless a peer writes the event through its relationship access.
function validateSystemScopeRequest (content: unknown, opts?: ValidateOptions): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];

  const permCheck = isPermissionArray(content.newPermissions, opts);
  if (!permCheck.ok) errors.push(`content.newPermissions: ${permCheck.reason}`);
  errors.push(...hiddenPermissionErrors('content.newPermissions', content.newPermissions));
  errors.push(...reachFeatureErrors('content.newPermissions', content.newPermissions));

  if (content.expires != null && typeof content.expires !== 'number') {
    errors.push('content.expires: must be a number (unix timestamp) if present');
  }
  if (content.message != null) checkLocalizable(errors, 'content.message', content.message, true);

  return errors.length === 0 ? ok() : fail(...errors);
}

/**
 * Whether a scope update's `features` is refused: anything but exactly
 * `{ reach: false }` (a feature is turned off by a scope update, never on,
 * and only reach). False when the content carries no `features`.
 */
function scopeUpdateFeaturesRefused (content: unknown): boolean {
  if (!isPlainObject(content) || content.features == null) return false;
  const f = content.features;
  return !isPlainObject(f) || Object.keys(f).length !== 1 || f.reach !== false;
}

function validateSystemScopeUpdate (content: unknown, opts?: ValidateOptions): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];

  // Either responds to a request (scopeRequestEventId + accept) OR self-initiated (newPermissions),
  // or turns relationship reach off (`features: { reach: false }`, alone or with either).
  const hasRequestRef = content.scopeRequestEventId != null;
  const hasAccept = content.accept != null;
  const hasNewPerms = content.newPermissions != null;
  const hasFeatures = content.features != null;

  if (!hasRequestRef && !hasNewPerms && !hasFeatures) {
    errors.push(
      'content: must carry either scopeRequestEventId (response-to-request) or newPermissions (self-initiated)'
    );
  }
  if (hasFeatures && scopeUpdateFeaturesRefused(content)) {
    errors.push('content.features: only { reach: false } may be set by a scope update');
  }

  if (hasRequestRef && typeof content.scopeRequestEventId !== 'string') {
    errors.push('content.scopeRequestEventId: must be a string if present');
  }
  if (hasAccept && typeof content.accept !== 'boolean') {
    errors.push('content.accept: must be a boolean if present');
  }
  if (hasNewPerms) {
    const permCheck = isPermissionArray(content.newPermissions, opts);
    if (!permCheck.ok) errors.push(`content.newPermissions: ${permCheck.reason}`);
    errors.push(...hiddenPermissionErrors('content.newPermissions', content.newPermissions));
    errors.push(...reachFeatureErrors('content.newPermissions', content.newPermissions));
  }

  return errors.length === 0 ? ok() : fail(...errors);
}

/**
 * The offer rule on relationship reach, for any permission set that ends on
 * the accepter's consent grant (a scope request or a scope update's
 * `newPermissions`): `relationshipReach` is about the holder's own
 * relationships and is never handed to the requester (`forbidden` passes).
 */
function reachFeatureErrors (field: string, permissions: unknown): string[] {
  return grantsRelationshipReach(permissions) ? [field + ': the relationshipReach feature cannot be granted to the requester'] : [];
}

/** Whether `permissions` holds `relationshipReach` at another setting than `forbidden`. */
function grantsRelationshipReach (permissions: unknown): boolean {
  return Array.isArray(permissions) && permissions.some((p) => isPlainObject(p) && p.feature === 'relationshipReach' && p.setting !== 'forbidden');
}

/**
 * What no offer may ask of the accepter: a stream permission on a stream the
 * plugin manages on the accepter's account (`:_cmc:inbox`, which holds every
 * grant endpoint the accepter received, the `:_cmc:_internal` subtree, a
 * chats / collectors leaf, the apps root), nor a stream of any hidden region
 * (account delegation's internal subtree too). The grant minted at accept adds
 * its own create-only on the inbox and contribute on the relationship's
 * channels; an offer naming them would only confuse the grant (two entries
 * for one stream). Enforced at write and again by the accept. `*` is a
 * legitimate ask (the accepter's data): the plugin-managed streams are kept
 * out of its reach by the grant's explicit inbox entry and by the read
 * layer's internal-subtree filter.
 */
function offerPermissionViolations (permissions: unknown): string[] {
  if (!Array.isArray(permissions)) return [];
  const errors: string[] = [];
  // One level per stream (`a` and `:local:a` are one stream): a grant cannot
  // hold two entries for one stream, so an offer cannot ask for two.
  const seen = new Set<string>();
  for (const p of permissions) {
    // An offer hands permissions on the accepter's account to the requester;
    // relationship reach is about the holder's own relationships.
    if (isPlainObject(p) && p.feature === 'relationshipReach' && p.setting !== 'forbidden') {
      errors.push('content.request.permissions: the relationshipReach feature cannot be offered');
      continue;
    }
    if (!isPlainObject(p) || typeof p.streamId !== 'string') continue;
    if (C.isPluginManagedStreamId(p.streamId)) {
      errors.push('content.request.permissions: ' + p.streamId + ' is managed by the plugin on the accepter\'s account and cannot be offered');
    } else if (isHiddenStreamId(p.streamId)) {
      errors.push('content.request.permissions: ' + p.streamId + ' is a hidden stream of the platform and cannot be offered');
    }
    const id: string = canonicalStreamId(p.streamId);
    if (seen.has(id)) {
      errors.push('content.request.permissions: stream ' + p.streamId + ' appears more than once (one level per stream)');
    }
    seen.add(id);
  }
  return errors;
}

/**
 * The rule for an offer that requires a verified email address
 * (`request.requireVerifiedEmail: true`: the accept is refused while the
 * accepting account's primary address is not proved). Such an offer must ask
 * to read the address, and keep that entry mandatory when the person may
 * choose entries: the requester then always receives the address whose proof
 * it required, and never learns that an account has a proved address without
 * being granted it. A membership holds no account stream, so it cannot carry
 * the requirement. Enforced on the requester's write and again by the accept,
 * on the offer as read.
 *
 * Takes the offer's `request` object; returns the violations (empty when the
 * offer is admissible). `null` reads as absent, like the other optional flags.
 */
function verifiedEmailOfferViolations (request: unknown): string[] {
  if (!isPlainObject(request) || request.requireVerifiedEmail == null) return [];
  if (typeof request.requireVerifiedEmail !== 'boolean') {
    return ['content.request.requireVerifiedEmail: must be a boolean if present'];
  }
  if (!request.requireVerifiedEmail) return [];
  if (request.membership === true) {
    return ['content.request.requireVerifiedEmail: a membership offer cannot require a verified email'];
  }
  const permissions: unknown[] = Array.isArray(request.permissions) ? request.permissions : [];
  const emailEntry = permissions.find((p) => isPlainObject(p) && typeof p.streamId === 'string' &&
    canonicalStreamId(p.streamId) === C.ACCOUNT_EMAIL_STREAM_ID && p.level === 'read') as Record<string, unknown> | undefined;
  if (emailEntry == null) {
    return ['content.request.requireVerifiedEmail: the offer must ask ' + C.ACCOUNT_EMAIL_STREAM_ID + ' at level read'];
  }
  if (request.allowUserChoice === true && emailEntry.mandatory !== true) {
    return ['content.request.requireVerifiedEmail: with allowUserChoice, the ' + C.ACCOUNT_EMAIL_STREAM_ID + ' entry must be mandatory'];
  }
  return [];
}

/**
 * The account-stream rules of accesses.create applied to a permission set
 * the plugin is about to store through the mall (which applies none of
 * them): hidden or unknown account streams, the account root or an account
 * field above `read`. Judged on copies, so the caller's set keeps its
 * spelling. Returns the refusal as an APIError, or null when the set passes.
 */
async function accountStreamPermissionsError (permissions: unknown): Promise<{ message: string; data?: unknown } | null> {
  const accountStreams = require('business/src/system-streams/index.ts');
  // Idempotent; the rules read the account-stream state it sets.
  await accountStreams.init();
  const { validateAccountStreamPermissions } = require('business/src/accesses/accountStreamPermissions.ts');
  const copies = (Array.isArray(permissions) ? permissions : [])
    .filter(isPlainObject)
    .map((p) => ({ ...p }));
  return validateAccountStreamPermissions(copies);
}

// --- Group accounts ---

/** A stream-permission level a membership may hold on the group account. */
const MEMBERSHIP_LEVELS = new Set(['read', 'contribute']);

/**
 * The rule for what a membership offer (`request.membership: true`) may ask:
 * stream permissions only, on user-creatable `:_cmc:apps:<app>[:<path>]`
 * ids, at level `read` or `contribute`, no feature permission, `accessType`
 * absent or `shared`. Enforced on the requester's write and again by the
 * group's accept: a membership asking for the inbox (every grant token), `*`,
 * a chats / collectors leaf, `manage`, or a delegable (`app`) access would
 * be one consent click away.
 *
 * Takes the offer's `request` object; returns the violations (empty when the
 * offer is admissible). At write, shape errors are also reported by
 * `validateRequest`; the accept, which judges the offer as read, gets a
 * violation for a non-object request or a non-array `permissions` too.
 */
function membershipOfferViolations (request: unknown): string[] {
  const errors: string[] = [];
  if (!isPlainObject(request)) return ['request: must be an object'];
  const perms = request.permissions;
  if (!Array.isArray(perms)) return ['request.permissions: must be an array'];
  for (const p of perms) {
    if (!isPlainObject(p)) { errors.push('request.permissions: entries must be objects'); continue; }
    if (typeof p.feature === 'string') {
      errors.push('request.permissions: a membership carries no feature permission (' + p.feature + ')');
      continue;
    }
    if (typeof p.streamId !== 'string' || !C.isUserCreatableStreamId(p.streamId)) {
      errors.push('request.permissions: a membership is scoped to user-creatable ' +
        C.NS_APPS + ':<app>[:<path>] streams only (got ' + JSON.stringify(p.streamId) + ')');
      continue;
    }
    // Accepting the offer creates the stream: the same rule as streams.create
    // (no whitespace or control character in a stream id).
    if (/[\s\u0000-\u001f\u007f]/.test(p.streamId)) { // eslint-disable-line no-control-regex
      errors.push('request.permissions: a stream id holds no whitespace or control character (got ' + JSON.stringify(p.streamId) + ')');
      continue;
    }
    if (typeof p.level !== 'string' || !MEMBERSHIP_LEVELS.has(p.level)) {
      errors.push('request.permissions: a membership holds read or contribute at most (got ' +
        JSON.stringify(p.level) + ' on ' + p.streamId + ')');
    }
  }
  if (request.accessType != null && request.accessType !== 'shared') {
    errors.push('request.accessType: a membership access is never delegable (got ' + JSON.stringify(request.accessType) + ')');
  }
  return errors;
}

/** `isPermissionArray`, plus: every entry is a stream permission (no feature permission). */
function isStreamPermissionArray (v: unknown): { ok: boolean; reason?: string } {
  const check = isPermissionArray(v);
  if (!check.ok) return check;
  for (const p of v as unknown[]) {
    if (!isPlainObject(p) || typeof p.streamId !== 'string') {
      return { ok: false, reason: 'stream permissions only' };
    }
  }
  return { ok: true };
}

/**
 * `consent/member-access-cmc`, as a member writes it: the patient, optionally
 * the relationship scope (default: the trigger's stream), the permissions
 * asked (stream permissions only; default: each stream the group was offered,
 * at read, or at create-only where only that was offered) and the child's
 * lifetime in seconds. The server-owned outcome fields are not judged here: a
 * client value is dropped before the write
 * (memberAccessHooks.ts, createMemberAccessServerOwnedFieldsHook).
 */
function validateMemberAccess (content: unknown): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];
  const cp = content.counterparty;
  if (!isPlainObject(cp) || typeof cp.username !== 'string' || cp.username.length === 0 ||
      typeof cp.host !== 'string' || cp.host.length === 0) {
    errors.push('content.counterparty.{username,host}: required non-empty strings');
  }
  if (content.scopeStreamId != null &&
      (typeof content.scopeStreamId !== 'string' || !C.isUserCreatableStreamId(content.scopeStreamId))) {
    errors.push('content.scopeStreamId: must be a user-creatable ' + C.NS_APPS + ':* stream id if present');
  }
  if (content.permissions != null) {
    const check = isStreamPermissionArray(content.permissions);
    if (!check.ok) errors.push('content.permissions: ' + check.reason);
  }
  if (content.expireAfter != null &&
      (typeof content.expireAfter !== 'number' || !Number.isFinite(content.expireAfter) || content.expireAfter <= 0)) {
    errors.push('content.expireAfter: must be a positive number of seconds if present');
  }
  return errors.length === 0 ? ok() : fail(...errors);
}

/**
 * `consent/member-revoke-cmc`, as the server writes it (a client write is
 * refused before validation). Judged on the dispatch path for completeness.
 */
function validateMemberRevoke (content: unknown): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];
  const m = content.member;
  if (!isPlainObject(m) || typeof m.username !== 'string' || typeof m.host !== 'string') {
    errors.push('content.member.{username,host}: required strings');
  }
  if (typeof content.membershipAccessId !== 'string' || content.membershipAccessId.length === 0) {
    errors.push('content.membershipAccessId: required non-empty string');
  }
  if (typeof content.reason !== 'string' || !C.MEMBER_REVOKE_REASONS.includes(content.reason)) {
    errors.push('content.reason: must be one of ' + C.MEMBER_REVOKE_REASONS.join(', '));
  }
  if (!Array.isArray(content.records)) {
    errors.push('content.records: must be an array');
  } else {
    for (const r of content.records) {
      if (!isPlainObject(r) || typeof r.relationshipAccessId !== 'string' ||
          typeof r.childAccessId !== 'string' || typeof r.expires !== 'number' ||
          !isPlainObject(r.counterparty)) {
        errors.push('content.records: each record carries relationshipAccessId, counterparty, childAccessId, expires');
        break;
      }
    }
  }
  return errors.length === 0 ? ok() : fail(...errors);
}

const RELATIONSHIP_STATES = new Set(['live', 'ended']);
const RELATIONSHIP_MODES = new Set(['single-use', 'open-link']);
const RELATIONSHIP_ENDED_BY = new Set(['self', 'counterparty', 'unknown']);

/**
 * `consent/relationship-cmc`, as the server writes it (relationshipRecord.ts;
 * a client create is refused before validation). Judged for completeness.
 */
function validateRelationship (content: unknown): ValidationResult {
  if (!isPlainObject(content)) return fail('content must be an object');
  const errors: string[] = [];
  const cp = content.counterparty;
  if (!isPlainObject(cp) || typeof cp.username !== 'string' || cp.username.length === 0 ||
      typeof cp.host !== 'string' || cp.host.length === 0) {
    errors.push('content.counterparty.{username,host}: required non-empty strings');
  }
  if (typeof content.scopeStreamId !== 'string' || content.scopeStreamId.length === 0) {
    errors.push('content.scopeStreamId: required non-empty string');
  }
  if (typeof content.appCode !== 'string' || content.appCode.length === 0) {
    errors.push('content.appCode: required non-empty string');
  }
  if (typeof content.state !== 'string' || !RELATIONSHIP_STATES.has(content.state)) {
    errors.push('content.state: must be one of ' + [...RELATIONSHIP_STATES].join(', '));
  }
  if (content.inviteEventId != null && typeof content.inviteEventId !== 'string') {
    errors.push('content.inviteEventId: must be a string or null');
  }
  if (content.mode != null && (typeof content.mode !== 'string' || !RELATIONSHIP_MODES.has(content.mode))) {
    errors.push('content.mode: must be one of ' + [...RELATIONSHIP_MODES].join(', ') + ', or null');
  }
  if (content.membership != null && typeof content.membership !== 'boolean') {
    errors.push('content.membership: must be a boolean if present');
  }
  if (content.endedBy != null && (typeof content.endedBy !== 'string' || !RELATIONSHIP_ENDED_BY.has(content.endedBy))) {
    errors.push('content.endedBy: must be one of ' + [...RELATIONSHIP_ENDED_BY].join(', '));
  }
  for (const field of ['acceptedAt', 'endedAt']) {
    if (content[field] != null && (typeof content[field] !== 'number' || !Number.isFinite(content[field]))) {
      errors.push('content.' + field + ': must be a number if present');
    }
  }
  return errors.length === 0 ? ok() : fail(...errors);
}

function validateBackChannel (raw: unknown): ValidationResult {
  if (!isPlainObject(raw)) {
    return fail('content: must be an object');
  }
  const content = raw;
  const errors: string[] = [];
  const from = content.from as { username?: unknown; host?: unknown } | undefined;
  if (from == null || typeof from.username !== 'string' ||
      typeof from.host !== 'string') {
    errors.push('content.from.{username,host}: required strings');
  }
  if (typeof content.apiEndpoint !== 'string' || (content.apiEndpoint as string).length === 0) {
    errors.push('content.apiEndpoint: required non-empty string');
  }
  // remoteChatStreamId / remoteCollectorStreamId / appCode are optional
  // (older requesters may not send them; the receiver tolerates absence
  // and falls back to whatever was already on the data-grant access).
  return errors.length === 0 ? ok() : fail(...errors);
}

// --- Dispatcher ---

const VALIDATORS: { [k: string]: (content: unknown, opts?: ValidateOptions) => ValidationResult } = {
  [C.ET_REQUEST]: validateRequest,
  [C.ET_ACCEPT]: validateAccept,
  [C.ET_REFUSE]: validateRefuse,
  [C.ET_REVOKE]: validateRevoke,
  [C.ET_INVALIDATE_LINK]: validateInvalidateLink,
  [C.ET_CHAT]: validateChat,
  [C.ET_SYSTEM_ALERT]: validateSystemAlert,
  [C.ET_SYSTEM_ACK]: validateSystemAck,
  [C.ET_SYSTEM_SCOPE_REQUEST]: validateSystemScopeRequest,
  [C.ET_SYSTEM_SCOPE_UPDATE]: validateSystemScopeUpdate,
  [C.ET_BACK_CHANNEL]: validateBackChannel,
  [C.ET_MEMBER_ACCESS]: validateMemberAccess,
  [C.ET_MEMBER_REVOKE]: validateMemberRevoke,
  [C.ET_RELATIONSHIP]: validateRelationship,
};

function isKnownEventType (eventType: string): boolean {
  return Object.prototype.hasOwnProperty.call(VALIDATORS, eventType);
}

function validate (eventType: string, content: unknown, opts?: ValidateOptions): ValidationResult {
  if (!isKnownEventType(eventType)) {
    return fail(`unknown cmc event type: ${eventType}`);
  }
  return VALIDATORS[eventType](content, opts);
}

export {
  validate,
  isKnownEventType,
  validateRequest,
  validateAccept,
  validateRefuse,
  validateRevoke,
  validateInvalidateLink,
  validateChat,
  validateSystemAlert,
  validateSystemAck,
  validateSystemScopeRequest,
  validateSystemScopeUpdate,
  validateBackChannel,
  validateMemberAccess,
  validateMemberRevoke,
  validateRelationship,
  membershipOfferViolations,
  offerPermissionViolations,
  grantsRelationshipReach,
  scopeUpdateFeaturesRefused,
  verifiedEmailOfferViolations,
  accountStreamPermissionsError,
};
