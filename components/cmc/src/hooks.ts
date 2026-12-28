/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { accessBaseId } from 'business/src/accesses/refs.ts';
const require = createRequire(import.meta.url);

/**
 * Middleware factories for the CMC plugin's write-hooks.
 *
 * Each factory takes a `deps` object (errors factory, and per hook a mall,
 * a logger, ...; the internal read guards take none) and returns an
 * api-server-shaped middleware: `(context, params, result, next) → void`.
 *
 * These are pure factories (no module-level side effects, no api-server
 * imports) so they can be unit-tested with fake deps. Wiring into the
 * real chain lives in api-server (see methods/events.ts, methods/streams.ts
 * and methods/accesses.ts).
 */

const C = require('./constants.ts');
const validators = require('./validators.ts');
const provisioning = require('./provisioning.ts');
const { ensureReservedParentsOnce, createUnderReservedParent, _resetEnsuredUsersMemo }: typeof import('./reservedParents.ts') = require('./reservedParents.ts');
const anchorStreams = require('./anchorStreams.ts');
const relationshipKey = require('./relationshipKey.ts');
const chatOrch = require('./chatOrchestration.ts');
const slugMod = require('./slug.ts');
const { CmcErrorIds } = require('./errorIds.ts');
const reachStampMod: typeof import('./reachStamp.ts') = require('./reachStamp.ts');
const reachChildrenMod: typeof import('./reachChildren.ts') = require('./reachChildren.ts');
const memberPseudonym: typeof import('./memberPseudonym.ts') = require('./memberPseudonym.ts');

type MallAccessesLike = import('./_types.ts').MallAccessesLike;
type MemberAttribution = import('./memberPseudonym.ts').MemberAttribution;
type PseudonymMall = import('./memberPseudonym.ts').PseudonymMall;

type ApiError = Error & { id?: string; data?: unknown };
type ErrorFactory = {
  invalidOperation: (message: string, details?: Record<string, unknown>) => ApiError;
  forbidden: (message?: string, details?: Record<string, unknown>) => ApiError;
  unknownResource?: (resource: string, id?: unknown) => ApiError;
  tooManyAttempts?: (retryAfterSeconds?: number, options?: { message?: string; data?: unknown }) => ApiError;
  unexpectedError?: (err: unknown) => ApiError;
};

type Deps = {
  errors: ErrorFactory;
};

/**
 * The receiving-side chat hook's dependencies: the accesses (and, for the
 * group test, the events: pseudonym key, member ledger) of the receiving
 * account, and whether the catalogue in force accepts a `{ pseudonym }`.
 */
type ChatServerOwnedDeps = {
  mall?: {
    accesses: Pick<MallAccessesLike, 'get'>;
    events?: { getOne?: (userId: string, eventId: string) => Promise<Record<string, unknown> | null>; get?: (userId: string, params: Record<string, unknown>) => Promise<Array<Record<string, unknown>>> };
  };
  acceptsPseudonymSentBy?: () => Promise<boolean> | boolean;
};

/**
 * The from-stamping hook's dependencies. `memberAttributionOf` reads the
 * group account's `cmcGroup.memberAttribution` setting (absent: `member`);
 * `mall` holds the group's pseudonym key (needed for `pseudonym` only).
 */
type StampingDeps = Deps & {
  memberAttributionOf?: (userId: string) => Promise<MemberAttribution> | MemberAttribution;
  mall?: PseudonymMall;
  logger?: import('./_types.ts').CmcLogger;
};

type MethodContext = {
  newEvent?: { type?: string; content?: Record<string, unknown>; streamIds?: string[]; [k: string]: unknown };
  oldEvent?: { type?: string; streamIds?: string[] };
  user?: { id?: string };
  access?: {
    id?: string;
    type?: string;
    isPersonal?: () => boolean;
    canDeleteStream?: (streamId: string) => Promise<boolean>;
    canUpdateStream?: (streamId: string) => Promise<boolean>;
    canUpdateEventsOnStream?: (streamId: string) => Promise<boolean>;
    clientData?: {
      cmc?: {
        role?: string;
        appCode?: string | null;
        scopeStreamId?: string | null;
        capabilityId?: string | null;
        counterparty?: { username?: string; host?: string };
        features?: { chat?: unknown; systemMessaging?: unknown } | null;
      };
    };
  };
  event?: { streamIds?: string[]; [k: string]: unknown };
  cmc?: { isCmcEvent?: boolean; eventType?: string; streamIds?: string[]; [k: string]: unknown };
  [k: string]: unknown;
};
type MethodNext = (err?: unknown) => unknown;
// Per-method call params, heterogeneous across the hooked methods
// (events.create / streams.* / accesses.*); each hook narrows the
// fields it reads.
type HookParams = {
  id?: unknown;
  // events.get stream queries: ids and/or {streamId} query objects
  streams?: Array<string | { streamId?: string; [k: string]: unknown } | null>;
  clientData?: { cmc?: unknown; [k: string]: unknown } | null;
  update?: { id?: unknown; clientData?: { cmc?: unknown; [k: string]: unknown } | null; [k: string]: unknown } | null;
  // accesses.update: the stored access, loaded by the route before the
  // update is applied.
  targetAccess?: { clientData?: { cmc?: unknown } | null } | null;
  [k: string]: unknown;
} | null | undefined;
type HookResult = {
  access?: { permissions?: unknown; [k: string]: unknown } | null;
  [k: string]: unknown;
} | null | undefined;
type Middleware = (context: MethodContext, params: HookParams, result: HookResult, next: MethodNext) => unknown | Promise<unknown>;

/**
 * events.create hook: validates CMC event content against its schema (also
 * run on updates by createEventUpdateGuardHook).
 *
 * Behaviour:
 * - If `context.newEvent.streamIds` contains no `:_cmc:*` stream, passthrough.
 * - If the event type isn't a CMC type (`C.isCmcEventType`), passthrough
 *   (app-defined types under :_cmc:apps:* are not schema-validated by CMC);
 *   same for a CMC type with no registered validator.
 * - Otherwise validate via validators.validate(type, content); reject with
 *   `cmc-invalid-event-content` on failure.
 *
 * Sets `context.cmc = { isCmcEvent, streamIds, eventType? }` (the `:_cmc:*`
 * stream ids; the type when it is a CMC one) so downstream middleware can
 * branch.
 */
function createCmcContentValidationHook (deps: Deps): Middleware {
  return function cmcContentValidationHook (context, params, result, next) {
    const event = context.newEvent;
    if (event == null) return next();

    const streamIds: string[] = Array.isArray(event.streamIds) ? event.streamIds : [];
    const cmcStreamIds = streamIds.filter((id: string) => C.isCmcStreamId(id));
    if (cmcStreamIds.length === 0) return next();

    context.cmc = context.cmc || {};
    context.cmc.isCmcEvent = true;
    context.cmc.streamIds = cmcStreamIds;

    const type: unknown = event.type;
    // Recognise CMC types via the centralised set rather than a single
    // prefix check: after the rename to class/format-style names, types
    // span four classes (consent/*, message/chat-cmc, notification/cmc-*,
    // cmc-internal/*) so a `startsWith('cmc/')` would miss most of them.
    const isCmcType = C.isCmcEventType(type);
    if (isCmcType) {
      context.cmc.eventType = type as string;
    }

    if (!isCmcType) {
      // App-defined type in a :_cmc:* stream: pass through. Useful for app
      // organizational metadata under :_cmc:apps:* (e.g. a 'collector/metadata'
      // event the app uses for its own purposes). After the class/format
      // rename the CMC types share their class namespaces (consent, message,
      // notification) with potentially app-defined formats; we no longer
      // try to claim every event in those classes: only the exact set of
      // CMC-known types is intercepted for content validation.
      return next();
    }

    if (!validators.isKnownEventType(type)) {
      // Edge: a CMC-known type with no registered validator (e.g. ET_RETRY,
      // which is plugin-internal). Pass through: no app-side validation
      // applies.
      return next();
    }

    // An unknown feature permission name is refused on the author's own
    // write, not on what a peer delivers (an older core may still send one;
    // the accept side reads offers tolerantly too). A peer delivers an offer
    // to the inbox, and a scope request or update through its relationship
    // access. The bounds on an offer's `requesterMeta` follow the same rule:
    // an offer already sent, or one of an older core, is still taken.
    const accessCmc = context?.access?.clientData?.cmc;
    const fromPeer = streamIds.includes(C.NS_INBOX) ||
      (accessCmc != null && C.RELATIONSHIP_ROLES.includes(accessCmc.role as string));
    const ownWrite = !fromPeer;
    // A scope update turns a feature off, never on, and only reach.
    if (type === C.ET_SYSTEM_SCOPE_UPDATE && validators.scopeUpdateFeaturesRefused(event.content)) {
      return next(deps.errors.invalidOperation(
        'A scope update may only turn relationship reach off (features: { reach: false }).',
        { id: CmcErrorIds.SCOPE_UPDATE_FEATURE_REFUSED }
      ));
    }
    // The name an accept asks for its data grant: never one of the names the
    // plugin derives for a relationship's accesses (they are computable; see
    // `createAccessReservedNameGuardHook`), refused on the shape, as
    // `accesses.create` refuses it.
    if (type === C.ET_ACCEPT && C.isDerivedAccessName((event.content as { accessName?: unknown } | undefined)?.accessName)) {
      return next(reservedAccessNameError(deps));
    }
    const validation = validators.validate(type as string, event.content, { knownFeaturesOnly: ownWrite, boundRequesterMeta: ownWrite });
    if (!validation.valid) {
      return next(deps.errors.invalidOperation(
        'CMC event content failed schema validation for ' + type,
        { id: 'cmc-invalid-event-content', eventType: type, errors: validation.errors }
      ));
    }

    next();
  };
}

/**
 * events.create hook: a membership offer (`consent/request-cmc` with
 * `request.membership: true`) may only ask what a membership may hold on the
 * group account (validators.membershipOfferViolations); a violation is
 * refused with `cmc-membership-permissions-invalid`. On an admissible offer
 * two fields are rewritten whatever the client sent: `allowUserChoice` is
 * `true` (the administrator picks the teams) and `features.chat` is `false`
 * (no member-to-group chat in this release). The group's accept re-applies
 * the same rule on the offer it reads, so an older or foreign requester core
 * cannot bypass it. Runs after the content validation.
 */
function createMembershipOfferHook (deps: Deps): Middleware {
  return function cmcMembershipOfferHook (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null || event.type !== C.ET_REQUEST) return next();
    const content = event.content;
    const request = content?.request as Record<string, unknown> | undefined;
    if (request == null || typeof request !== 'object' || request.membership !== true) return next();
    const violations = validators.membershipOfferViolations(request);
    if (violations.length > 0) {
      return next(deps.errors.invalidOperation(
        'A membership offer may hold stream permissions on the group\'s ' + C.NS_APPS +
          ':* streams only, at read or contribute, as a plain shared access',
        { id: CmcErrorIds.MEMBERSHIP_PERMISSIONS_INVALID, errors: violations }
      ));
    }
    const features = (request.features != null && typeof request.features === 'object')
      ? request.features as Record<string, unknown>
      : {};
    event.content = {
      ...content,
      request: {
        ...request,
        allowUserChoice: true,
        features: { ...features, chat: false },
      },
    };
    context.newEvent = event;
    next();
  };
}

// The types only the server writes, through the mall: the record of an
// offboarding sweep and the record of a relationship (relationshipRecord.ts).
const SERVER_ONLY_TYPES = new Set<string>([C.ET_MEMBER_REVOKE, C.ET_RELATIONSHIP]);

/**
 * events.create hook: `consent/member-revoke-cmc` (the server's record of an
 * offboarding sweep) and `consent/relationship-cmc` (the server's record of a
 * relationship) are written by the plugin through the mall; a client create
 * of either type, with any token, is refused (403, `cmc-protected-event-write`).
 * An update keeps their content as stored (preserveServerOwnedContent).
 */
function createMemberRevokeWriteGuardHook (deps: Deps): Middleware {
  return function cmcMemberRevokeWriteGuard (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null || typeof event.type !== 'string' || !SERVER_ONLY_TYPES.has(event.type)) return next();
    return next(deps.errors.forbidden(
      'Events of type ' + event.type + ' are written by the server only',
      { id: CmcErrorIds.PROTECTED_EVENT_WRITE, eventType: event.type }
    ));
  };
}

/**
 * True for a `parentId` under which user code may not place a stream: any
 * `:_cmc:*` id except `:_cmc:apps` itself and the user-creatable region
 * below it. The plugin reads its own regions by stream query
 * (`:_cmc:_internal:retries` and its descendants are the retry queue,
 * `:_cmc:inbox` the deliveries), so a user stream parented there would have
 * its events read as the plugin's records, whatever the stream's own id.
 */
function isReservedParentId (parentId: unknown): parentId is string {
  const id = C.canonicalLocalStreamId(parentId);
  if (typeof id !== 'string' || !C.isCmcStreamId(id)) return false;
  if (id === C.NS_APPS) return false;
  return !C.isUserCreatableStreamId(id);
}

/** The refusal for a `parentId` inside a plugin-managed region. */
function reservedParentError (deps: Deps, parentId: string, streamId: unknown): ApiError {
  return deps.errors.invalidOperation(
    'Stream parent "' + parentId + '" lives in a plugin-managed region of :_cmc:; only :_cmc:apps and its user-created streams take children',
    { id: 'cmc-reserved-stream', parentId, ...(typeof streamId === 'string' ? { streamId } : {}) }
  );
}

/**
 * streams.create hook: rejects creates of reserved CMC streams, and creates
 * under a reserved parent.
 *
 * Behaviour, on the new stream's id:
 * - If the target stream-id isn't under `:_cmc:`, passthrough (to the
 *   parent check).
 * - If the target is exactly one of the six reserved parents
 *   (`C.RESERVED_PARENT_STREAM_IDS`: `:_cmc:`, `:_cmc:inbox`, `:_cmc:apps`,
 *   `:_cmc:_internal`, `:_cmc:_internal:retries`, `:_cmc:_internal:members`),
 *   reject: the CMC plugin provisions these (at user creation, else lazily).
 * - If the target is at or beneath a plugin-managed sub-segment
 *   (`chats` / `collectors`) anywhere under `:_cmc:apps:<app-code>:...`,
 *   reject: the plugin auto-creates these at acceptance time.
 * - If the target is otherwise under `:_cmc:apps:` (user-creatable region),
 *   passthrough.
 * - Otherwise (any other `:_cmc:*` location, e.g. `:_cmc:_internal:*`),
 *   reject: user code may not create plugin-managed streams.
 *
 * Then on `parentId`, whatever the id (a plain id, or none): a parent inside
 * a plugin-managed region (`isReservedParentId`) is refused with the same
 * `cmc-reserved-stream` id. `:_cmc:apps` and the user-created streams under
 * it keep taking children. For every token type, the owner's included: the
 * plugin's regions hold its records and the peers' deliveries.
 */
function createStreamCreateReservedRootHook (deps: Deps): Middleware {
  return function streamCreateReservedRootHook (context, params, result, next) {
    // params can be either the plain stream payload OR { update: {...} }
    // depending on the entrypoint. Be tolerant.
    const target = (params != null && typeof params === 'object' && params.update != null)
      ? params.update
      : params;
    // Judge the canonical ids: `:local:<id>` resolves to the same stream as
    // `<id>`, so the raw alias must not slip a reserved id past these checks.
    const id: unknown = C.canonicalLocalStreamId(target?.id);
    const parentId: unknown = C.canonicalLocalStreamId(target?.parentId);

    if (typeof id === 'string' && C.isCmcStreamId(id)) {
      // Reject creation of the reserved parents themselves.
      if (C.RESERVED_PARENT_STREAM_IDS.includes(id)) {
        return next(deps.errors.invalidOperation(
          'Stream "' + id + '" is reserved and auto-provisioned by the CMC plugin',
          { id: 'cmc-reserved-stream', streamId: id }
        ));
      }
      // Reject everything else under :_cmc: but the children of :_cmc:apps
      // (user-creatable).
      if (!C.isUserCreatableStreamId(id)) {
        return next(deps.errors.invalidOperation(
          'Stream "' + id + '" lives in a plugin-managed region of :_cmc:; only :_cmc:apps:* is user-creatable',
          { id: 'cmc-reserved-stream', streamId: id }
        ));
      }
    }

    if (isReservedParentId(parentId)) {
      return next(reservedParentError(deps, parentId, id));
    }
    next();
  };
}

/**
 * streams.update hook: a plugin-managed stream cannot be trashed.
 *
 * `streams.update` takes `{ id, update: { trashed?, parentId?, ... } }`.
 * Trashing a plugin-managed stream (`:_cmc:inbox`, the `:_cmc:_internal`
 * subtree, a `chats` / `collectors` leaf of a live relationship) would break
 * the deliveries and records that live on it exactly as a delete would (a
 * trashed inbox refuses every peer delivery), so `update.trashed === true` on
 * such a stream is refused with `cmc-reserved-stream` (400), for every token
 * including personal. A `chats` / `collectors` leaf whose relationship has
 * ended may be trashed, as `streams.delete` allows (see
 * `createStreamDeleteReservedRootHook`); without `mall` it stays refused. The
 * MOVE checks (a move into a plugin region, and a move of a plugin-managed
 * stream) live in the `streams.update` prerequisites, where the stored parent
 * is known, so a rename that merely repeats the current parentId is not
 * treated as a move.
 */
function createStreamUpdateReservedRootHook (deps: Deps & { mall?: { accesses: MallAccessesLike } }): Middleware {
  return async function cmcStreamUpdateReservedRootHook (context, params, _result, next) {
    const update = params?.update;
    if (update == null || typeof update !== 'object') return next();
    if ((update as { trashed?: unknown }).trashed !== true) return next();
    const id: unknown = C.canonicalLocalStreamId(params?.id);
    if (typeof id === 'string' && C.isPluginManagedStreamId(id)) {
      if (await mayEraseEndedChannelStream(deps.mall, context, id, 'update')) return next();
      return next(deps.errors.invalidOperation(
        'Stream "' + id + '" is managed by the CMC plugin and cannot be trashed',
        { id: 'cmc-reserved-stream', streamId: id }
      ));
    }
    next();
  };
}

/**
 * streams.delete hook: reserved-root immutability.
 *
 * Symmetric counterpart to `createStreamCreateReservedRootHook`. Even
 * a personal token (which bypasses per-access permission checks via
 * `AccessLogic._canManageStream` returning true for personal) MUST NOT
 * be able to delete one of the plugin-auto-provisioned reserved
 * parents: deleting `:_cmc:` would silently break every active CMC
 * relationship on the account because subsequent inbox / chat /
 * system events would land on a non-existent parent and 400.
 *
 * Behaviour mirrors the create-hook decisions (refusals carry
 * `cmc-reserved-stream-undeletable`):
 *   - Outside `:_cmc:` → passthrough.
 *   - Hit one of the six reserved parents (`C.RESERVED_PARENT_STREAM_IDS`,
 *     see the create hook) → reject.
 *   - Inside `:_cmc:apps:` and NOT under a `chats|collectors` segment
 *     (i.e. `isUserCreatableStreamId(id) === true`) → passthrough.
 *   - A chat / collector stream (`…:chats:<slug>`, `…:collectors:<slug>`)
 *     whose relationship has ended (no relationship access left for its
 *     scope and counterparty), asked by a token that may manage it →
 *     passthrough: revoking keeps it and its
 *     events, and the account owner may erase them. Without `mall` (unit
 *     fakes) it stays refused. `mergeEventsWithParent: true` is refused
 *     there: it would move the counterparty's messages into the plugin's
 *     `chats` / `collectors` parent rather than erase them.
 *   - Everything else under `:_cmc:` (`:_cmc:_internal:*`,
 *     chats/collectors parents, children of a live relationship) → reject.
 */
function createStreamDeleteReservedRootHook (deps: Deps & { mall?: { accesses: MallAccessesLike } }): Middleware {
  return async function cmcStreamDeleteReservedRootHook (context, params, _result, next) {
    const id: unknown = C.canonicalLocalStreamId(params?.id);
    if (typeof id !== 'string') return next();
    if (!C.isCmcStreamId(id)) return next();

    if (C.RESERVED_PARENT_STREAM_IDS.includes(id)) {
      return next(deps.errors.invalidOperation(
        'Stream "' + id + '" is reserved by the CMC plugin and may not be deleted',
        { id: 'cmc-reserved-stream-undeletable', streamId: id }
      ));
    }

    if (C.isUserCreatableStreamId(id)) return next();

    if (await mayEraseEndedChannelStream(deps.mall, context, id, 'delete')) {
      if (params?.mergeEventsWithParent === true) {
        return next(deps.errors.invalidOperation(
          'Stream "' + id + '" holds the messages of an ended relationship: delete them with it (mergeEventsWithParent: false)',
          { id: 'cmc-reserved-stream-undeletable', streamId: id }
        ));
      }
      return next();
    }

    return next(deps.errors.invalidOperation(
      'Stream "' + id + '" lives in a plugin-managed region of :_cmc: and may not be deleted directly',
      { id: 'cmc-reserved-stream-undeletable', streamId: id }
    ));
  };
}

/**
 * True when the calling access may manage `streamId` and its relationship
 * has ended (`relationshipEnded`). The permission is checked first, so a
 * token that may not manage the stream gets the same refusal whether the
 * relationship is live or not.
 */
async function mayEraseEndedChannelStream (
  mall: { accesses: MallAccessesLike } | undefined,
  context: MethodContext,
  streamId: string,
  action: 'delete' | 'update'
): Promise<boolean> {
  const access = context?.access;
  if (access == null) return false;
  if (!isPersonalAccess(access)) {
    const check = action === 'delete' ? access.canDeleteStream : access.canUpdateStream;
    if (typeof check !== 'function' || !(await check.call(access, streamId))) return false;
  }
  return await relationshipEnded(mall, context?.user?.id, streamId);
}

/**
 * True when `streamId` is a chat / collector stream (`…:chats:<slug>`,
 * `…:collectors:<slug>`) and no relationship access of the account serves
 * its scope and counterparty any more (the same selection the revoke uses).
 * False for any other stream, without a mall or user, and when the accesses
 * cannot be read: the stream then stays protected.
 */
async function relationshipEnded (mall: { accesses: MallAccessesLike } | undefined, userId: string | undefined, streamId: string): Promise<boolean> {
  if (mall == null || userId == null) return false;
  const parsed = relationshipKey.parseChannelStream(streamId);
  if (parsed == null) return false;
  try {
    const accesses = await mall.accesses.get(userId, {});
    return relationshipKey.selectRelationshipAccess({
      accesses,
      role: C.RELATIONSHIP_ROLES,
      counterparty: parsed.counterparty,
      scopeStreamId: parsed.scopeStreamId,
      appCode: parsed.appCode,
    }) == null;
  } catch (_e) {
    return false;
  }
}

/**
 * Lazy auto-provision hook for the reserved `:_cmc:*` parents.
 *
 * Accounts that pre-date the CMC deploy, and any account whose
 * creation-time provisioning failed (best effort: business/src/users/
 * repository.ts does not fail the registration for it), don't have the
 * six reserved parents (`:_cmc:`, `:_cmc:inbox`, `:_cmc:apps`,
 * `:_cmc:_internal`, `:_cmc:_internal:retries`, `:_cmc:_internal:members`;
 * the last one is also created lazily by the member ledger on accounts
 * provisioned before it existed, since the probe below reads `:_cmc:` only).
 * They are provisioned lazily, on the account's first `:_cmc:*` operation.
 *
 * "First operation" includes READS. Wiring this only into the write
 * paths left every read-first consumer permanently broken: an app whose
 * first CMC act is an inbox watcher
 * (`events.get {streams: [':_cmc:inbox']}`) got
 * `unknown-referenced-resource` on every poll, because the stream-query
 * validation resolves ids that were never created (open-pryv.io#111).
 *
 * This middleware MUST fire BEFORE any code path that depends on the
 * parents existing (verifyCanCreateEventsOnStream on writes,
 * streamQueryCheckPermissionsAndReplaceStars on reads, parent-id
 * resolution in streams.create).
 *
 * Gating:
 *   - events.create: `context.newEvent.streamIds` holds a `:_cmc:*` id,
 *     or the event type is a CMC type.
 *   - streams.create: the new stream's id is `:_cmc:*`.
 *   - events.get (read path): `params.streams` references a `:_cmc:*`
 *     id (string form, `{streamId}` object form, or an any/all/not list).
 *   - accesses.create/update: called directly by the app-scope
 *     provisioning hook before it creates a `:_cmc:apps:<app>` leaf.
 *
 * Cost guard (this now sits on a polling path): a per-process memo of
 * already-ensured user-ids short-circuits repeat calls, and on a memo
 * miss a single cheap stream read decides whether provisioning is
 * needed at all, so the steady state of an inbox watcher is one Set
 * lookup, not six create attempts.
 *
 * Failure is non-fatal (logged): the downstream call surfaces its own
 * clearer error if provisioning truly didn't take.
 */

// The memo, the probe and the recreation on a refused create live in
// reservedParents.ts (shared with the plugin's other stream creators).

/**
 * True when `params.streams` (events.get) references any `:_cmc:*`
 * stream. Accepts both accepted wire forms: bare id strings and
 * `{streamId, …}` query objects (as events.get's hidden-region scrub).
 */
function streamsParamReferencesCmc (streams: unknown): boolean {
  if (!Array.isArray(streams)) return false;
  return streams.some((s) => {
    if (typeof s === 'string') return C.isCmcStreamId(s);
    if (s != null && typeof s === 'object') {
      const sid = (s as { streamId?: unknown }).streamId;
      if (typeof sid === 'string' && C.isCmcStreamId(sid)) return true;
      // Logical-query form: {any|all|not: [ids]}
      for (const key of ['any', 'all', 'not']) {
        const list = (s as Record<string, unknown>)[key];
        if (Array.isArray(list) && list.some((id) => typeof id === 'string' && C.isCmcStreamId(id))) {
          return true;
        }
      }
    }
    return false;
  });
}

function createEnsureReservedParentsHook (deps: ProvisionDeps): Middleware {
  return async function cmcEnsureReservedParents (context, _params, _result, next) {
    const userId: string | undefined = context?.user?.id;
    if (userId == null) return next();

    let shouldEnsure = false;
    const newEvent = context.newEvent;
    if (newEvent != null) {
      const streamIds: string[] = Array.isArray(newEvent.streamIds) ? newEvent.streamIds : [];
      if (streamIds.some((id: string) => typeof id === 'string' && C.isCmcStreamId(id))) {
        shouldEnsure = true;
      } else if (C.isCmcEventType(newEvent.type)) {
        shouldEnsure = true;
      }
    }
    // streams.create case: caller supplies the new stream payload via
    // _params (events.ts uses context.newEvent; streams.ts uses params).
    if (!shouldEnsure && _params != null && typeof _params === 'object') {
      const targetId: unknown = _params.id ?? _params.update?.id;
      if (typeof targetId === 'string' && C.isCmcStreamId(targetId)) {
        shouldEnsure = true;
      }
      // events.get read path (#111).
      if (!shouldEnsure && streamsParamReferencesCmc(_params.streams)) {
        shouldEnsure = true;
      }
    }

    if (!shouldEnsure) return next();

    try {
      await ensureReservedParentsOnce(deps, userId);
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc/ensureReservedParents: failed (continuing)', {
        userId,
        error: String((err as Error)?.message || err),
      });
    }
    next();
  };
}

/**
 * events.create hook (also run on updates by createEventUpdateGuardHook):
 * `content.from` forge-prevention for
 * chat / system messages delivered into our per-app streams by a
 * counterparty-marked access (i.e. peer outbound POSTs that landed on
 * our :_cmc:apps:<app>:[<sub>:]chats:<slug> or
 * :_cmc:apps:<app>:[<sub>:]collectors:<slug>).
 *
 * `inboxWriteHook` already handles writes to `:_cmc:inbox` (lifecycle
 * events), including from-stamping with stricter validation
 * (rejection on missing identity). This hook is the sibling for
 * non-inbox CMC writes coming from peers. The peer's authentication
 * token is a counterparty-marked shared access on our server; its
 * `clientData.cmc.counterparty.{username, host}` was stamped at
 * handshake time from the OFFER metadata (server-derived, not
 * user-supplied), so it's the canonical identity. We overwrite
 * `event.content.from` with that identity before persist, dropping any
 * value the peer may have hand-crafted into the body.
 *
 * Behaviour:
 *   - Passthrough if no `context.newEvent`.
 *   - Passthrough if event type isn't a chat/system family member (chat,
 *     alert, ack, scope request, scope update).
 *   - Passthrough if writer is not a relationship access (role
 *     `counterparty` or `member`), i.e. self-writes from a personal/app
 *     token: local content.from is the app's hygiene problem, not a
 *     cross-actor forge vector (a chat create still loses `sentBy`, below).
 *   - Passthrough on writes to `:_cmc:inbox`: `inboxWriteHook` owns
 *     those (different rejection semantics on missing identity).
 *   - An access without a stored counterparty identity is refused
 *     (`cmc-counterparty-identity-missing`).
 *   - Otherwise: overwrite content.from with the access's stored
 *     counterparty identity.
 *
 * `message/chat-cmc` carries a second server-owned field, `sentBy` (the
 * member of a group who wrote a chat the group's core relays as the group):
 *   - a membership access writing a chat (create, off the inbox): no
 *     `content.from` (a member must not write a message that reads as the
 *     patient's), `content.sentBy` stamped from the membership's identity,
 *     per the group's `memberAttribution` setting (memberPseudonym.ts): the
 *     member's account, plus `disclosure` and `pseudonym` in the modes that
 *     do not forward it. A setting or a key that cannot be read refuses the
 *     write (never a fallback that discloses more). On update the stored
 *     value is kept;
 *   - a counterparty access (a peer's delivery): `from` stamped as above,
 *     `sentBy` kept only when it is a forwarded shape (`isForwardedSentBy`),
 *     else dropped;
 *   - any other writer, on create: `sentBy` dropped. An update keeps the
 *     stored value (preserveServerOwnedContent).
 */
function createCounterpartyFromStampingHook (deps: StampingDeps): Middleware {
  const TYPES_WITH_FROM = new Set([
    C.ET_CHAT, C.ET_SYSTEM_ALERT, C.ET_SYSTEM_ACK,
    C.ET_SYSTEM_SCOPE_REQUEST, C.ET_SYSTEM_SCOPE_UPDATE,
  ]);
  /** The member's `sentBy` for the group's mode; throws when the mode or the key cannot be read. */
  async function memberSentBy (userId: string | undefined, member: { username: string; host: string }): Promise<Record<string, string>> {
    let mode: MemberAttribution = memberPseudonym.DEFAULT_MEMBER_ATTRIBUTION;
    if (deps.memberAttributionOf != null) {
      if (typeof userId !== 'string') throw new Error('cmc: a member\'s chat without a loaded account');
      mode = memberPseudonym.memberAttributionOfValue(await deps.memberAttributionOf(userId));
    }
    return await memberPseudonym.stampedSentBy({ mall: deps.mall, logger: deps.logger }, userId, member, mode);
  }
  return async function cmcCounterpartyFromStampingHook (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null) return next();
    if (!TYPES_WITH_FROM.has(event.type)) return next();

    // A membership access delivers like a peer: its member identity is the
    // stamped counterparty too.
    const accessCmc = context?.access?.clientData?.cmc;
    if (accessCmc == null || !C.RELATIONSHIP_ROLES.includes(accessCmc.role as string)) {
      if (event.type === C.ET_CHAT && context.oldEvent == null) dropClientSentBy(event);
      return next();
    }

    const streamIds: string[] = Array.isArray(event.streamIds) ? event.streamIds : [];
    if (streamIds.includes(C.NS_INBOX)) return next();

    const counterparty = accessCmc.counterparty;
    if (counterparty?.username == null || counterparty?.host == null) {
      // No identity stored on access: can't stamp safely. Reject so the
      // peer's malformed access surfaces rather than persisting a write
      // with whatever they hand-crafted.
      return next(deps.errors.invalidOperation(
        'Counterparty access is missing identity (clientData.cmc.counterparty.{username,host})',
        { id: 'cmc-counterparty-identity-missing' }
      ));
    }

    if (event.type === C.ET_CHAT && accessCmc.role === C.ROLE_MEMBER) {
      // A member's reply, relayed as the group: who wrote it is the member.
      const content: Record<string, unknown> = { ...(event.content || {}) };
      delete content.from;
      // An update keeps the stored record (preserveServerOwnedContent): the
      // mode a message was written under does not change afterwards.
      if (context.oldEvent == null) {
        try {
          content.sentBy = await memberSentBy(context.user?.id, { username: counterparty.username, host: counterparty.host });
        } catch (err: unknown) {
          deps.logger?.warn?.('cmc: a member\'s chat was refused: the group\'s member attribution could not be applied', {
            userId: context.user?.id, error: String((err as Error)?.message || err),
          });
          return next(deps.errors.unexpectedError != null
            ? deps.errors.unexpectedError(err)
            : deps.errors.invalidOperation('The group\'s member attribution could not be applied', { id: 'unexpected-error' }));
        }
      }
      event.content = content;
      context.newEvent = event;
      return next();
    }

    const content: Record<string, unknown> = {
      ...(event.content || {}),
      from: { username: counterparty.username, host: counterparty.host },
    };
    if (event.type === C.ET_CHAT && !isForwardedSentBy(content.sentBy)) delete content.sentBy;
    event.content = content;
    context.newEvent = event;
    next();
  };
}

/** Exactly `{ username, host }`, both stamp strings (no space, no control character). */
function isStampIdentity (v: unknown): v is { username: string; host: string } {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return Object.keys(o).length === 2 && isStampString(o.username) && isStampString(o.host);
}

/** Exactly `{ pseudonym }`, a member pseudonym (memberPseudonym.ts). */
function isPseudonymSentBy (v: unknown): v is { pseudonym: string } {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return Object.keys(o).length === 1 && memberPseudonym.isPseudonym(o.pseudonym);
}

/** A `sentBy` shape a group's core forwards: the member's account, or a pseudonym. */
function isForwardedSentBy (v: unknown): v is { username: string; host: string } | { pseudonym: string } {
  return isStampIdentity(v) || isPseudonymSentBy(v);
}

/**
 * What the group's core forwards of a stored member reply's `sentBy`, by the
 * record written at create: no `disclosure` -> the account; `pseudonym` ->
 * `{ pseudonym }`; `none` or any other shape -> nothing (null).
 */
function forwardedSentByOf (stored: unknown): { username: string; host: string } | { pseudonym: string } | null {
  if (stored == null || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const o = stored as Record<string, unknown>;
  if (!('disclosure' in o)) return isStampIdentity(o) ? { username: o.username, host: o.host } : null;
  if (o.disclosure === memberPseudonym.DISCLOSURE_PSEUDONYM && memberPseudonym.isPseudonym(o.pseudonym)) return { pseudonym: o.pseudonym };
  return null;
}

/**
 * A `message/chat-cmc` as a counterparty access may read it (the API read
 * paths and the write responses). The counterparty of a group (a patient's
 * back-channel access) holds `contribute` on the group's chat stream for that
 * patient, where the group keeps its copy of its members' replies with the
 * member's account: such a reader gets the shape the group forwards
 * (`forwardedSentByOf`), never more. A forwarded shape already stored (the
 * peer's own delivery) is kept as is. Any other reader, and any other event,
 * is returned unchanged (the same object).
 */
function chatEventForReader<T> (access: unknown, event: T): T {
  const role = (access as { clientData?: { cmc?: { role?: unknown } | null } | null } | null | undefined)?.clientData?.cmc?.role;
  if (role !== C.ROLE_COUNTERPARTY) return event;
  const e = event as { type?: unknown; content?: unknown } | null | undefined;
  if (e == null || e.type !== C.ET_CHAT) return event;
  const content = e.content;
  if (content == null || typeof content !== 'object' || Array.isArray(content) || !('sentBy' in content)) return event;
  const stored = (content as Record<string, unknown>).sentBy;
  if (isForwardedSentBy(stored)) return event;
  const copy: Record<string, unknown> = { ...(content as Record<string, unknown>) };
  const forwarded = forwardedSentByOf(stored);
  if (forwarded == null) delete copy.sentBy; else copy.sentBy = forwarded;
  return { ...(event as object), content: copy } as T;
}

/** Remove a client-supplied `sentBy` from a chat being created. */
function dropClientSentBy (event: NonNullable<MethodContext['newEvent']>): void {
  const content = event.content;
  if (content == null || typeof content !== 'object' || Array.isArray(content) || !('sentBy' in content)) return;
  const copy = { ...content };
  delete copy.sentBy;
  event.content = copy;
}

/**
 * events.create hook, before the event-type content validation: a chat's
 * server-owned fields are settled before the published schema judges them,
 * so a malformed `sentBy` is dropped rather than refused (and a member's
 * `content.from`, which the member may not write, is removed). A counterparty
 * keeps a `sentBy` of a forwarded shape: `{ username, host }`, unless it names
 * this account itself or one of this account's own members (a peer cannot
 * attribute its message to someone the receiving account vouches for: on a
 * group account, a patient's message must never read as written by a
 * member); `{ pseudonym }`, unless this account is a group (`isGroupAccount`:
 * a patient must not make its message read as a pseudonymous member of the
 * group it writes to) or the event-type catalogue in force does not accept it
 * (`acceptsPseudonymSentBy`: a core still on a catalogue older than the
 * pseudonym drops it rather than refusing the delivery). Every other shape,
 * and every other writer's, is dropped. The member's own `sentBy` is stamped
 * later, by the from-stamping hook. Reads the event from the params (it runs
 * before `context.newEvent` is set when wired early) and from
 * `context.newEvent` alike. Without `mall` the member checks are skipped.
 */
function createChatServerOwnedFieldsHook (deps: ChatServerOwnedDeps = {}): Middleware {
  return async function cmcChatServerOwnedFields (context, params, _result, next) {
    const event = (context?.newEvent ?? params) as MethodContext['newEvent'] | null | undefined;
    if (event == null || event.type !== C.ET_CHAT) return next();
    const content = event.content;
    if (content == null || typeof content !== 'object' || Array.isArray(content)) return next();
    const accessCmc = context?.access?.clientData?.cmc;
    const streamIds: string[] = Array.isArray(event.streamIds) ? event.streamIds : [];
    const copy: Record<string, unknown> = { ...content };
    if (accessCmc?.role === C.ROLE_MEMBER && !streamIds.includes(C.NS_INBOX)) {
      delete copy.from;
      delete copy.sentBy;
    } else if (accessCmc?.role === C.ROLE_COUNTERPARTY) {
      if ('sentBy' in copy) {
        try {
          const sentBy = copy.sentBy;
          if (isStampIdentity(sentBy)) {
            if (await namesOwnSide(context, deps, sentBy)) delete copy.sentBy;
          } else if (isPseudonymSentBy(sentBy)) {
            if (await isGroupAccount(context, deps) ||
                (deps.acceptsPseudonymSentBy != null && !(await deps.acceptsPseudonymSentBy()))) delete copy.sentBy;
          } else {
            delete copy.sentBy;
          }
        } catch (err: unknown) {
          return next(err);
        }
      }
    } else {
      delete copy.sentBy;
    }
    event.content = copy;
    next();
  };
}

/**
 * Whether the receiving account is a group: it holds a membership access, or
 * (all its memberships ended) it keeps the traces of having had members: its
 * pseudonym key, or a record in its member ledger.
 */
async function isGroupAccount (context: MethodContext, deps: ChatServerOwnedDeps): Promise<boolean> {
  const userId = context.user?.id;
  if (deps.mall == null || typeof userId !== 'string') return false;
  const accesses = await deps.mall.accesses.get(userId, {});
  if ((accesses ?? []).some((a) => (a as { clientData?: { cmc?: { role?: unknown } } } | null)?.clientData?.cmc?.role === C.ROLE_MEMBER)) return true;
  const events = deps.mall.events;
  if (events?.getOne != null) {
    let key: Record<string, unknown> | null = null;
    try { key = await events.getOne(userId, memberPseudonym.PSEUDONYM_KEY_EVENT_ID); } catch (_e) { /* none */ }
    if (key != null && key.type === memberPseudonym.ET_PSEUDONYM_KEY) return true;
  }
  if (events?.get != null) {
    let ledger: Array<Record<string, unknown>> = [];
    // A stream not created yet (never a group) reads as no record.
    try { ledger = await events.get(userId, { streams: [{ any: [C.NS_INTERNAL_MEMBERS] }], limit: 1 }); } catch (_e) { /* none */ }
    if (Array.isArray(ledger) && ledger.length > 0) return true;
  }
  return false;
}

/** Whether `sentBy` names the receiving account itself (by username) or one of its membership accesses' members. */
async function namesOwnSide (context: MethodContext, deps: { mall?: { accesses: Pick<MallAccessesLike, 'get'> } }, sentBy: { username: string; host: string }): Promise<boolean> {
  const ownUsername = (context.user as { username?: unknown } | undefined)?.username;
  if (typeof ownUsername === 'string' && ownUsername.toLowerCase() === sentBy.username.toLowerCase()) return true;
  const userId = context.user?.id;
  if (deps.mall == null || typeof userId !== 'string') return false;
  let hostSlug: string;
  try { hostSlug = slugMod.slugifyHost(sentBy.host); } catch (_e) { return false; }
  const accesses = await deps.mall.accesses.get(userId, {});
  return relationshipKey.selectRelationshipAccess({
    accesses,
    role: C.ROLE_MEMBER,
    counterparty: { username: sentBy.username.toLowerCase(), hostSlug },
  }) != null;
}

/**
 * events.create / events.update hook: the relationship's features, enforced
 * on the RECEIVING side.
 *
 * The sending plugin refuses a chat (or a user alert / ack) when the
 * relationship's `features` turn it off, but a peer holding the
 * relationship's token can also write the event directly. This hook refuses
 * such a write: a counterparty access (`clientData.cmc.role ===
 * 'counterparty'`) whose `features.chat === false` cannot create a
 * `message/chat-cmc`, and one whose `features.systemMessaging === false`
 * cannot create a `notification/alert-cmc` / `notification/ack-cmc`.
 * On events.update it runs after the prerequisites, so `context.newEvent` is
 * the merged event: an update that keeps a gated type (editing an existing
 * chat message) or sets one (retyping another event) is refused alike.
 * Scope requests and scope updates are protocol messages, never gated.
 *
 * 403 `forbidden` with `data.id` set to the CMC error id: the token and the
 * stream are valid, the relationship's contract denies the write. A 4xx, so
 * a sending plugin does not retry it.
 *
 * Absent or null `features` (relationships accepted before features were
 * recorded) permit everything, as documented. A relationship provisioned
 * without chat has no chat stream or permission, so its write fails earlier;
 * this hook is what protects relationships provisioned before that.
 *
 * A membership access (role `member`) is judged first, with its own id
 * (`cmc-member-channel-not-supported`): it may only create a chat reply on a
 * patient chat stream of its teams (memberChatRefusal), within its chat
 * budget (429 `cmc-member-chat-rate-limited` when spent); any other chat,
 * alert or ack write of it, an update included, is refused.
 */
type ChatBudget = {
  reserve: (kind: 'chat', membershipAccessId: string) => Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }>;
};

type FeatureGateDeps = Deps & {
  // The per-membership chat budget (memberMintRegistry, kind `chat`). Absent:
  // a member's chat is not rate limited (unit wiring).
  registry?: ChatBudget;
  // Read to refuse a chat addressed to another membership. Absent: not checked.
  mall?: { accesses: Pick<MallAccessesLike, 'get'> };
};

/**
 * Why a membership's chat create is refused, or null when it is a reply on a
 * patient chat stream of its teams: exactly one stream, a
 * `<scope>:chats:<slug>` stream whose slug is neither the member's own nor
 * another membership's, on which the membership holds `contribute` or
 * `manage` (it reads what it answers; `create-only` does not).
 */
async function memberChatRefusal (context: MethodContext, deps: FeatureGateDeps, streamIds: string[]): Promise<string | null> {
  if (streamIds.length !== 1) return 'one-chat-stream-only';
  const streamId = C.canonicalLocalStreamId(streamIds[0]) as string;
  const parsed = chatOrch.parseChatStreamId(streamId);
  if (parsed == null) return 'not-a-chat-stream';
  const member = context.access?.clientData?.cmc?.counterparty;
  if (typeof member?.username !== 'string' || typeof member?.host !== 'string') return 'membership-identity-missing';
  let memberHostSlug: string | null = null;
  try { memberHostSlug = slugMod.slugifyHost(member.host); } catch (_e) { /* compared below as null */ }
  // The slug is lower case; the stamped user name is compared lower-cased.
  if (parsed.counterparty.username === member.username.toLowerCase() && parsed.counterparty.hostSlug === memberHostSlug) return 'own-chat-stream';
  if (deps.mall != null && typeof context.user?.id === 'string') {
    const accesses = await deps.mall.accesses.get(context.user.id, {});
    const toMembership = relationshipKey.selectRelationshipAccess({
      accesses,
      role: C.ROLE_MEMBER,
      counterparty: parsed.counterparty,
      scopeStreamId: parsed.scopeStreamId,
      appCode: parsed.appCode,
    });
    if (toMembership != null) return 'chat-to-a-membership';
  }
  const canUpdate = context.access?.canUpdateEventsOnStream;
  if (typeof canUpdate !== 'function' || (await canUpdate.call(context.access, streamId)) !== true) return 'contribute-required';
  return null;
}

function createCounterpartyFeatureGateHook (deps: FeatureGateDeps): Middleware {
  return async function cmcCounterpartyFeatureGateHook (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null) return next();
    const accessCmc = context?.access?.clientData?.cmc;
    // A membership access may reply on a patient's chat stream of its teams
    // (created only, relayed as the group, rate limited per membership); it
    // has no other chat, and no user-alert channel toward the group: refused
    // with its own id, before the feature contract.
    if (accessCmc?.role === C.ROLE_MEMBER) {
      if (event.type === C.ET_CHAT && context.oldEvent == null) {
        const streamIds: string[] = Array.isArray(event.streamIds) ? event.streamIds : [];
        let reason: string | null;
        try {
          reason = await memberChatRefusal(context, deps, streamIds);
        } catch (err: unknown) {
          return next(err);
        }
        if (reason != null) {
          return next(deps.errors.forbidden('A member may only reply on a patient chat stream of its teams, with contribute there', {
            id: CmcErrorIds.MEMBER_CHANNEL_NOT_SUPPORTED,
            eventType: event.type,
            reason,
          }));
        }
        const membershipAccessId = context.access?.id;
        if (deps.registry != null && typeof membershipAccessId === 'string') {
          const budget = await deps.registry.reserve('chat', membershipAccessId);
          if (!budget.ok) {
            const message = 'Too many chat messages for this membership; write again in ' + budget.retryAfterSeconds + ' s';
            const data = { id: CmcErrorIds.MEMBER_CHAT_RATE_LIMITED, retryAfterSeconds: budget.retryAfterSeconds };
            return next(deps.errors.tooManyAttempts != null
              ? deps.errors.tooManyAttempts(budget.retryAfterSeconds, { message, data })
              : deps.errors.forbidden(message, data));
          }
        }
        return next();
      }
      if (event.type === C.ET_CHAT || event.type === C.ET_SYSTEM_ALERT || event.type === C.ET_SYSTEM_ACK) {
        return next(deps.errors.forbidden('A member has no chat or alert channel to the group, and cannot edit a chat message', {
          id: CmcErrorIds.MEMBER_CHANNEL_NOT_SUPPORTED,
          eventType: event.type,
        }));
      }
      return next();
    }
    if (accessCmc?.role !== 'counterparty') return next();
    const features = accessCmc.features;
    if (event.type === C.ET_CHAT && features?.chat === false) {
      return next(deps.errors.forbidden('This relationship was negotiated without chat', {
        id: CmcErrorIds.CHAT_DISABLED,
        eventType: event.type,
      }));
    }
    if ((event.type === C.ET_SYSTEM_ALERT || event.type === C.ET_SYSTEM_ACK) &&
        features?.systemMessaging === false) {
      return next(deps.errors.forbidden('This relationship was negotiated without system messaging', {
        id: CmcErrorIds.SYSTEM_MESSAGING_DISABLED,
        eventType: event.type,
      }));
    }
    next();
  };
}

/** True for a capability offer stream, `:_cmc:_internal:offer:<capabilityId>` (canonical id). */
function isOfferStreamId (id: unknown): id is string {
  return typeof id === 'string' && id.startsWith(C.NS_INTERNAL + ':offer:');
}

/** True for the inbox and the plugin-internal subtree (store-prefix aware). */
function isProtectedStreamId (id: unknown): boolean {
  const canonical = C.canonicalLocalStreamId(id);
  return typeof canonical === 'string' && (canonical === C.NS_INBOX || C.isCmcInternalStreamId(canonical));
}

function isPersonalAccess (access: MethodContext['access']): boolean {
  return typeof access?.isPersonal === 'function' && access.isPersonal() === true;
}

/**
 * events.update hook: the create-time CMC protections, applied to updates by
 * app and shared accesses. Runs after the prerequisites, so `context.oldEvent`
 * is the stored event and `context.newEvent` the merged one.
 *
 * Refused (403, `cmc-protected-event-write`):
 *   - any update of an event that is, or would be, on `:_cmc:inbox` or under
 *     `:_cmc:_internal` (those records are written by peers and the plugin;
 *     the latter whatever the token, a personal one included);
 *   - a type change to or from a CMC type;
 *   - an update of a member record (MEMBER_RECORD_TYPES, below).
 * A counterparty's change to a channel message it did not write is refused
 * first (403, `cmc-counterparty-not-author`).
 * Then, as on create: the CMC content is validated on the merged event, and a
 * counterparty's `content.from` is stamped from its access.
 * A personal access is not restricted otherwise, but its update is validated
 * as its create would be, when it changes the content, the type or the
 * streams.
 */
// The group account's member records: the ask (`consent/member-access-cmc`)
// and the offboarding sweep (`consent/member-revoke-cmc`), and the record of a
// relationship (`consent/relationship-cmc`, on any account). Members hold
// `contribute` on the team streams these live on; only the owner's personal
// token updates or deletes them (the audit trail).
const MEMBER_RECORD_TYPES = new Set<string>([C.ET_MEMBER_ACCESS, C.ET_MEMBER_REVOKE, C.ET_RELATIONSHIP]);

/**
 * events.delete hook: no token, a personal one included, deletes an event
 * under `:_cmc:_internal` (403, `cmc-protected-event-write`). An app or shared
 * access may not delete a member record (above) nor an event on `:_cmc:inbox`
 * (same id); a membership may not delete a chat message (same id), and a
 * counterparty may not delete a channel message it did not write (403,
 * `cmc-counterparty-not-author`). Runs after the stored event is loaded
 * (`context.oldEvent`). Personal accesses are not restricted otherwise.
 */
// The message types of a CMC channel (chat, system messages, scope requests
// and updates): the ones a peer delivers.
const CMC_CHANNEL_TYPES = new Set<string>([
  C.ET_CHAT, C.ET_SYSTEM_ALERT, C.ET_SYSTEM_ACK,
  C.ET_SYSTEM_SCOPE_REQUEST, C.ET_SYSTEM_SCOPE_UPDATE,
]);

/** A channel message: a CMC message type, or an event on a `chats` / `collectors` stream. */
function isChannelEvent (event: { type?: unknown; streamIds?: unknown } | null | undefined): boolean {
  if (event == null) return false;
  if (typeof event.type === 'string' && CMC_CHANNEL_TYPES.has(event.type)) return true;
  return Array.isArray(event.streamIds) && event.streamIds.some((s) => typeof s === 'string' && C.isAppNestedPluginStream(s));
}

/** The base id of an access reference or a `createdBy` (`<id>[:<serial>][ <callerId>]`). */
function accessBaseOf (ref: unknown): string | null {
  return typeof ref === 'string' ? accessBaseId(ref.split(' ')[0]) : null;
}

/**
 * The refusal of a counterparty access's change to a channel message it did
 * not create, or null. A counterparty access is the peer's token on this
 * account (a relationship's back-channel, or the consent grant the requester's
 * core delivers through): it may change the messages it delivered, never the
 * account's own nor a third party's (on a group account, a member's reply,
 * whose `content.from` a peer's update would re-stamp). The author is the
 * event's `createdBy`, compared by base id (an access's serial and a caller
 * id do not change who it is). The plugin itself never updates or deletes a
 * peer's events: every delivery is a create. Judged on the stored event and,
 * on update, on the new one (moving an event into a chat stream).
 */
function counterpartyNotAuthorRefusal (deps: Deps, context: MethodContext): ApiError | null {
  const access = context?.access;
  if (access?.clientData?.cmc?.role !== C.ROLE_COUNTERPARTY) return null;
  const oldEvent = context?.oldEvent as ({ type?: unknown; streamIds?: unknown; createdBy?: unknown } | undefined);
  if (oldEvent == null) return null;
  if (!isChannelEvent(oldEvent) && !isChannelEvent(context?.newEvent)) return null;
  const author = accessBaseOf(oldEvent.createdBy);
  if (author != null && author === accessBaseOf(access?.id)) return null;
  return deps.errors.forbidden(
    'A counterparty access may only change the messages it wrote',
    { id: CmcErrorIds.COUNTERPARTY_NOT_AUTHOR }
  );
}

function createEventDeleteGuardHook (deps: Deps): Middleware {
  return function cmcEventDeleteGuard (context, _params, _result, next) {
    const oldEvent = context?.oldEvent;
    if (oldEvent == null) return next();
    const streamIds: string[] = Array.isArray(oldEvent.streamIds) ? oldEvent.streamIds : [];
    // The plugin-internal subtree, whatever the token (a personal one
    // included), as on create and update: the retry queue and the member
    // ledger hold what the server acts on later (a ledger record deleted
    // would end the sweep of its member access). The server deletes its own
    // records through the mall, not this API.
    if (streamIds.some((s: unknown) => {
      const id = C.canonicalLocalStreamId(s);
      return typeof id === 'string' && C.isCmcInternalStreamId(id);
    })) {
      return next(deps.errors.forbidden(
        'Events under ' + C.NS_INTERNAL + ' cannot be deleted',
        { id: CmcErrorIds.PROTECTED_EVENT_WRITE }
      ));
    }
    if (isPersonalAccess(context?.access)) return next();
    const notAuthor = counterpartyNotAuthorRefusal(deps, context);
    if (notAuthor != null) return next(notAuthor);
    if (streamIds.some(isProtectedStreamId)) {
      return next(deps.errors.forbidden(
        'Events on ' + C.NS_INBOX + ' or ' + C.NS_INTERNAL + ' cannot be deleted with this access',
        { id: CmcErrorIds.PROTECTED_EVENT_WRITE }
      ));
    }
    if (typeof oldEvent.type === 'string' && MEMBER_RECORD_TYPES.has(oldEvent.type)) {
      return next(deps.errors.forbidden(
        'The server\'s records (' + oldEvent.type + ') are deleted by the owner only',
        { id: CmcErrorIds.PROTECTED_EVENT_WRITE, eventType: oldEvent.type }
      ));
    }
    // A membership cannot trash or delete a chat message: a member's reply
    // carries its attribution on the group side.
    if (oldEvent.type === C.ET_CHAT && context?.access?.clientData?.cmc?.role === C.ROLE_MEMBER) {
      return next(deps.errors.forbidden(
        'A member cannot delete a chat message',
        { id: CmcErrorIds.PROTECTED_EVENT_WRITE, eventType: oldEvent.type }
      ));
    }
    next();
  };
}

/** Whether an update changes the event's content, type or streams. */
function changesValidatedFields (oldEvent: Record<string, unknown>, newEvent: Record<string, unknown>): boolean {
  if (oldEvent.type !== newEvent.type) return true;
  if (!isDeepStrictEqual(oldEvent.content, newEvent.content)) return true;
  const ids = (e: Record<string, unknown>) => (Array.isArray(e.streamIds) ? [...e.streamIds].sort() : []);
  return !isDeepStrictEqual(ids(oldEvent), ids(newEvent));
}

function createEventUpdateGuardHook (deps: Deps): Middleware {
  const validateContent = createCmcContentValidationHook(deps);
  const stampFrom = createCounterpartyFromStampingHook(deps);
  return function cmcEventUpdateGuard (context, params, result, next) {
    const oldEvent = context?.oldEvent;
    const newEvent = context?.newEvent;
    if (oldEvent == null || newEvent == null) return next();
    // Nothing is moved into or out of the plugin-internal subtree, whatever
    // the token (see createInternalWriteGuardHook): a record the server wrote
    // elsewhere and moved into the retry queue names the plugin as its author.
    const touchesInternal = [oldEvent.streamIds, newEvent.streamIds].some((ids) =>
      (Array.isArray(ids) ? ids : []).some((s: unknown) => typeof s === 'string' && C.isCmcInternalStreamId(s)));
    if (touchesInternal) {
      return next(deps.errors.forbidden(
        'Events under ' + C.NS_INTERNAL + ' cannot be updated',
        { id: CmcErrorIds.PROTECTED_EVENT_WRITE }
      ));
    }
    // The person's own update is not restricted, but what it writes is
    // judged as on create (strict for the person's own write). Only when it
    // changes what the validation reads (content, type, streams): an update
    // of anything else is not refused for stored content it does not touch
    // (e.g. an offer written before a rule was tightened).
    if (isPersonalAccess(context?.access)) {
      if (!changesValidatedFields(oldEvent, newEvent)) return next();
      return validateContent(context, params, result, next);
    }
    const notAuthor = counterpartyNotAuthorRefusal(deps, context);
    if (notAuthor != null) return next(notAuthor);
    const oldStreamIds: string[] = Array.isArray(oldEvent.streamIds) ? oldEvent.streamIds : [];
    const newStreamIds: string[] = Array.isArray(newEvent.streamIds) ? newEvent.streamIds : [];
    if (oldStreamIds.some(isProtectedStreamId) || newStreamIds.some(isProtectedStreamId)) {
      return next(deps.errors.forbidden(
        'Events on ' + C.NS_INBOX + ' or ' + C.NS_INTERNAL + ' cannot be updated with this access',
        { id: CmcErrorIds.PROTECTED_EVENT_WRITE }
      ));
    }
    if (oldEvent.type !== newEvent.type &&
        (C.isCmcEventType(oldEvent.type) || C.isCmcEventType(newEvent.type))) {
      return next(deps.errors.forbidden(
        'The type of an event cannot be changed to or from a CMC type with this access',
        { id: CmcErrorIds.PROTECTED_EVENT_WRITE, eventType: newEvent.type }
      ));
    }
    if (typeof oldEvent.type === 'string' && MEMBER_RECORD_TYPES.has(oldEvent.type)) {
      return next(deps.errors.forbidden(
        'The server\'s records (' + oldEvent.type + ') are updated by the owner only',
        { id: CmcErrorIds.PROTECTED_EVENT_WRITE, eventType: oldEvent.type }
      ));
    }
    validateContent(context, params, result, (err?: unknown) => {
      if (err != null) return next(err);
      stampFrom(context, params, result, next);
    });
  };
}

/**
 * events.create hook: the plugin-internal subtree is written by the plugin
 * itself (through the mall, never this API). A capability access may write
 * into its own responses stream (`clientData.cmc.capabilityId`, server-set);
 * anything else under `:_cmc:_internal` is refused (403,
 * `cmc-protected-event-write`), whatever the token (a personal one included)
 * or what a `*` grant would resolve to: the retry queue and the member ledger
 * hold what the server acts on later.
 */
function createInternalWriteGuardHook (deps: Deps): Middleware {
  return function cmcInternalWriteGuard (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null) return next();
    const streamIds: string[] = Array.isArray(event.streamIds) ? event.streamIds : [];
    // A capability's offer stream holds the one offer its core minted (through
    // the mall, never this API): no token writes there, a personal one
    // included. An offer is valid only in that stream (handleAccept).
    const offerStream = streamIds.map((s) => C.canonicalLocalStreamId(s)).find(isOfferStreamId);
    if (offerStream != null) {
      return next(deps.errors.forbidden(
        'Events cannot be created in a capability offer stream',
        { id: CmcErrorIds.PROTECTED_EVENT_WRITE, streamId: offerStream }
      ));
    }
    const capabilityId = context?.access?.clientData?.cmc?.capabilityId;
    const ownResponses = typeof capabilityId === 'string' && capabilityId.length > 0
      ? C.responsesStreamIdFor(capabilityId)
      : null;
    for (const rawId of streamIds) {
      // Judge the canonical id: a `:local:` alias resolves to the same
      // internal stream, so it must not slip past this guard.
      const id = C.canonicalLocalStreamId(rawId);
      if (typeof id === 'string' && C.isCmcInternalStreamId(id) && id !== ownResponses) {
        return next(deps.errors.forbidden(
          'Events cannot be created in ' + C.NS_INTERNAL + ' with this access',
          { id: CmcErrorIds.PROTECTED_EVENT_WRITE, streamId: id }
        ));
      }
    }
    next();
  };
}

/**
 * accesses.create hook: forge-prevention.
 *
 * The `clientData.cmc` namespace is owned end-to-end by the CMC plugin:
 * `role`, `appCode`, `counterparty`, `capability`, `requestEventId`,
 * `features` are all populated by `mall.accesses.create` /
 * `mall.accesses.update` calls inside the plugin (handshake +
 * acceptOrchestration + capabilityMintHook + scope-update). User code
 * has no legitimate reason to populate any field under this key, and
 * allowing it would let a malicious app forge a counterparty role on
 * its own access (bypassing the handshake) or stamp a fake
 * `capability.state` to confuse the lifecycle.
 *
 * The CMC plugin reaches the storage layer via `mall.accesses.create` /
 * `mall.accesses.update`, NOT via the api-server route, so blocking
 * `clientData.cmc.*` at the route level is safe.
 *
 * Behaviour: if `params.clientData?.cmc != null` (any nested fields),
 * reject with `cmc-clientdata-cmc-forbidden`, with one exception: a
 * delegable (`app`) consent grant may create a member's child access with
 * exactly `{ role: 'member-child', member: { username, host } }`
 * (memberChildStamp), stored rebuilt from the grant; a malformed stamp, or
 * a `*` / `:_cmc:` permission on such a child, is refused with
 * `cmc-member-stamp-invalid`. Other `clientData.*` keys pass through
 * unchanged.
 *
 * Pair: `createAccessUpdateForgePreventionHook` does the same for the
 * `params.update.clientData.cmc` path on `accesses.update`.
 */
type ReachCreateSettings = { enabled: boolean; maxTtl: number; maxLivePerGrant?: number };
type ReachCreateDeps = Deps & {
  reach?: () => ReachCreateSettings;
  // The account's accesses: the grant's reach children (expired ones
  // deleted, live ones counted against the cap). Without it, no count.
  mall?: { accesses: MallAccessesLike };
  logger?: import('./_types.ts').CmcLogger;
  now?: () => number;
};

function reachCreateRefused (deps: Deps, reason: string): ApiError {
  return deps.errors.forbidden(
    'This core does not create a reach access through this grant (' + reason + ')',
    { id: CmcErrorIds.REACH_STAMP_REFUSED, reason }
  );
}

function createAccessCreateForgePreventionHook (deps: ReachCreateDeps): Middleware {
  return function cmcAccessCreateForgePreventionHook (context, params, result, next) {
    const clientData = params?.clientData;
    if (clientData == null || typeof clientData !== 'object' || clientData.cmc == null) {
      // On a relationship with reach, every access created through the
      // consent grant names who it is for: an unstamped create is refused,
      // whatever this core's reach switch says (the relationship's own term
      // decides).
      if (reachStampMod.isReachGrant(context.access as Parameters<typeof reachStampMod.isReachGrant>[0])) {
        return next(deps.errors.forbidden(
          'On a relationship with reach, an access created through the consent grant must carry a stamp naming who it is for',
          { id: CmcErrorIds.STAMP_REQUIRED }
        ));
      }
      return next();
    }
    // A reach child: the requesting core minting an access for one of its
    // applications (reachStamp.ts).
    const payload = clientData.cmc as { role?: unknown } | null;
    if (payload != null && typeof payload === 'object' && payload.role === C.ROLE_REACH_CHILD) {
      const settings: ReachCreateSettings = deps.reach?.() ?? { enabled: false, maxTtl: C.REACH_CONFIG_DEFAULTS.maxTtl };
      const createParams = (params ?? {}) as Parameters<typeof reachStampMod.reachChildStamp>[2];
      const verdict = reachStampMod.reachChildStamp(context.access as Parameters<typeof reachStampMod.reachChildStamp>[0], payload, createParams, settings);
      if (!verdict.ok) {
        if (verdict.kind === 'not-admitted') {
          return next(deps.errors.invalidOperation(
            'clientData.cmc is reserved for the CMC plugin and may not be supplied by user code',
            { id: CmcErrorIds.CLIENTDATA_CMC_FORBIDDEN }
          ));
        }
        if (verdict.kind === 'refused') return next(reachCreateRefused(deps, verdict.reason));
        return next(deps.errors.invalidOperation(verdict.message, { id: CmcErrorIds.REACH_STAMP_INVALID }));
      }
      params!.clientData = { ...clientData, cmc: verdict.stamp };
      params!.permissions = verdict.permissions;
      // The grant's reach children: the expired ones deleted (one of them
      // may hold the name asked), the live ones counted against the cap.
      const userId = context.user?.id;
      if (deps.mall == null || typeof userId !== 'string') return next();
      const maxLive = settings.maxLivePerGrant ?? C.REACH_CONFIG_DEFAULTS.maxLivePerGrant;
      const mall = deps.mall;
      const grantId = String(context.access!.id);
      // The verdict awaited in its own try, `next` called outside it: a
      // storage error refuses the create, and the rest of the chain never
      // runs inside this catch.
      return (async () => {
        let r: import('./reachChildren.ts').ReachCreateVerdict;
        try {
          r = await reachChildrenMod.beforeReachCreate(userId, grantId, maxLive, { mall, logger: deps.logger, now: deps.now });
        } catch (err: unknown) {
          return next(err);
        }
        return r.ok ? next() : next(reachCreateRefused(deps, r.reason));
      })();
    }
    // The one admitted write: a group's core minting a member's access on
    // this account through the delegable (`app`) consent grant it holds.
    // The stamp is rebuilt field by field from the authenticated grant, never
    // copied from the payload or spread from the grant's own `counterparty`
    // (which carries the group's back-channel endpoint, token included, and
    // `/access-info` returns clientData to the token holder).
    const stamp = memberChildStamp(context.access, clientData.cmc);
    if (stamp === 'not-admitted') {
      return next(deps.errors.invalidOperation(
        'clientData.cmc is reserved for the CMC plugin and may not be supplied by user code',
        { id: CmcErrorIds.CLIENTDATA_CMC_FORBIDDEN }
      ));
    }
    if (stamp === 'invalid') {
      return next(deps.errors.invalidOperation(
        'clientData.cmc on an access created through a consent grant must be exactly ' +
          '{ role: "member-child", member: { username, host } }',
        { id: CmcErrorIds.MEMBER_STAMP_INVALID }
      ));
    }
    // A member's child reads named data streams only: never `*` (which
    // reaches the patient's `:_cmc:` tree) nor a `:_cmc:` stream.
    const perms = params?.permissions;
    if (Array.isArray(perms) && perms.some((p) => {
      const sid = (p as { streamId?: unknown })?.streamId;
      return sid === '*' || (typeof sid === 'string' && C.isCmcStreamId(sid));
    })) {
      return next(deps.errors.invalidOperation(
        'An access created with the member stamp holds named data streams only',
        { id: CmcErrorIds.MEMBER_STAMP_INVALID }
      ));
    }
    params!.clientData = { ...clientData, cmc: stamp };
    next();
  };
}

/**
 * After `createAccess`, for a reach child (`reachChildren.afterReachCreate`):
 * the grant read again (reach turned off since the create loaded it, or this
 * core's switch off: the new child is deleted and the create refused
 * `cmc-reach-stamp-refused` / `reach-off` or `disabled`), then the grant's
 * live reach children counted again, the new one included (more than the
 * cap: deleted, refused `too-many`). Nothing is answered on a refusal: the
 * token never leaves.
 */
function createReachChildCreatedHook (deps: ReachCreateDeps): Middleware {
  return async function cmcReachChildCreatedHook (context, params, result, next) {
    const maybe = result?.access as import('./_types.ts').CmcAccessLike | null | undefined;
    const userId = context.user?.id;
    if (maybe == null || maybe.clientData?.cmc?.role !== C.ROLE_REACH_CHILD || deps.mall == null || typeof userId !== 'string') return next();
    const created = maybe;
    const settings: ReachCreateSettings = deps.reach?.() ?? { enabled: false, maxTtl: C.REACH_CONFIG_DEFAULTS.maxTtl };
    const maxLivePerGrant = settings.maxLivePerGrant ?? C.REACH_CONFIG_DEFAULTS.maxLivePerGrant;
    let verdict: import('./reachChildren.ts').ReachCreateVerdict;
    try {
      verdict = await reachChildrenMod.afterReachCreate(userId, created, { enabled: settings.enabled, maxLivePerGrant }, { mall: deps.mall, logger: deps.logger, now: deps.now });
    } catch (err: unknown) {
      // Not judged: the child is not answered.
      deps.logger?.error?.('cmc/reachChildren: the check after a reach create failed; the new child is deleted', { userId, accessId: created.id, error: String((err as Error)?.message || err) });
      try { await deps.mall.accesses.delete(userId, { id: accessBaseId(created.id) ?? String(created.id) }); } catch (_e) { /* ends at its expiry */ }
      delete result!.access;
      return next(err);
    }
    if (verdict.ok) return next();
    delete result!.access;
    return next(reachCreateRefused(deps, verdict.reason));
  };
}

type MemberChildStamp = {
  role: string;
  member: { username: string; host: string };
  group: { username: string; host: string };
  viaAccessId: string;
  scopeStreamId: string | null;
  appCode: string | null;
};

const STAMP_FIELD_MAX = 200;

// No whitespace, no control character (C0, DEL, C1), no bidirectional
// override or isolate, no zero-width or joiner character: the stamp is
// rendered by the patient's audit page and exported as is, and one member
// name must not be able to read as another.
// eslint-disable-next-line no-control-regex -- rejecting C0/C1 control characters is the point
const STAMP_STRING = /^[^\s\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+$/;

function isStampString (v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= STAMP_FIELD_MAX && STAMP_STRING.test(v);
}

/**
 * The stored `clientData.cmc` of a member's child access, built from the
 * authenticated grant, or why none is built: `'not-admitted'` when the caller
 * is not a delegable consent grant (the existing refusal stands), `'invalid'`
 * when the payload is not exactly the member stamp (a distinct id, so a
 * group's core can tell an older core's refusal from a bug of its own).
 */
function memberChildStamp (access: MethodContext['access'], payload: unknown): MemberChildStamp | 'not-admitted' | 'invalid' {
  const grant = access?.clientData?.cmc;
  if (access == null || grant == null || access.type !== 'app' || grant.role !== C.ROLE_COUNTERPARTY ||
      typeof access.id !== 'string' || access.id.length === 0) {
    return 'not-admitted';
  }
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) return 'invalid';
  const p = payload as Record<string, unknown>;
  const keys = Object.keys(p);
  if (keys.length !== 2 || p.role !== C.ROLE_MEMBER_CHILD) return 'invalid';
  const member = p.member;
  if (member == null || typeof member !== 'object' || Array.isArray(member)) return 'invalid';
  const m = member as Record<string, unknown>;
  if (Object.keys(m).length !== 2 || !isStampString(m.username) || !isStampString(m.host)) return 'invalid';
  const group = grant.counterparty;
  if (!isStampString(group?.username) || !isStampString(group?.host)) return 'not-admitted';
  return {
    role: C.ROLE_MEMBER_CHILD,
    member: { username: m.username, host: m.host },
    group: { username: group!.username as string, host: group!.host as string },
    viaAccessId: access.id,
    scopeStreamId: typeof grant.scopeStreamId === 'string' ? grant.scopeStreamId : null,
    appCode: typeof grant.appCode === 'string' ? grant.appCode : null,
  };
}

function createAccessUpdateForgePreventionHook (deps: Deps): Middleware {
  return function cmcAccessUpdateForgePreventionHook (context, params, result, next) {
    const update = params?.update;
    const clientData = update?.clientData;
    if (clientData != null && typeof clientData === 'object' && clientData.cmc != null) {
      return next(deps.errors.invalidOperation(
        'clientData.cmc is reserved for the CMC plugin and may not be supplied by user code',
        { id: CmcErrorIds.CLIENTDATA_CMC_FORBIDDEN }
      ));
    }
    next();
  };
}

/**
 * accesses.create / accesses.update hook: the names the plugin gives a
 * relationship's accesses (`C.isDerivedAccessName`: the back channel, the data
 * grant) are derived from the app code and the counterparty, so anyone can
 * compute them. A create under such a name, or an update giving an access
 * such a name it does not already hold (after the route loaded the target,
 * `params.targetAccess`), is refused on the name alone, for every token,
 * whether an access holds the name or not: a duplicate-name refusal would tell
 * that the account has the relationship, and an access created first under
 * the name would stop the relationship's own from being minted. The plugin
 * creates its accesses through the data-access layer, never through this
 * route.
 */
function createAccessReservedNameGuardHook (deps: Deps, method: 'create' | 'update'): Middleware {
  return function cmcAccessReservedNameGuard (_context, params, _result, next) {
    const name = method === 'create' ? params?.name : params?.update?.name;
    if (!C.isDerivedAccessName(name)) return next();
    if (method === 'update' && name === (params?.targetAccess as { name?: unknown } | null | undefined)?.name) return next();
    return next(reservedAccessNameError(deps));
  };
}

/** The one refusal of a reserved access name (`C.isDerivedAccessName`), wherever it is asked for. */
function reservedAccessNameError (deps: Deps): ApiError {
  return deps.errors.invalidOperation(
    'This name has the form the CMC plugin gives to relationship accesses: choose another one',
    { id: CmcErrorIds.RESERVED_ACCESS_NAME }
  );
}

/**
 * accesses.update hook, after the route loaded the target
 * (`params.targetAccess`): an access that carries `clientData.cmc` keeps it.
 * The update merges `clientData` one level deep and `null` removes a key, so
 * `{ clientData: { cmc: null } }` or `{ clientData: null }` would strip the
 * namespace from any access the caller may update: a consent grant could
 * remove the member stamp from a child it minted. Those two shapes are
 * refused; an update of OTHER `clientData` keys leaves the namespace as
 * stored and passes (a non-null `cmc` is refused by the forge hook before
 * this). The plugin's own writes go through the mall and never reach this
 * hook. Mirrors the DPoP binding guard. A reach child's permissions and
 * expiry are changed by the personal access only.
 */
function createAccessUpdateStampGuardHook (deps: Deps): Middleware {
  return function cmcAccessUpdateStampGuard (context, params, _result, next) {
    const update = params?.update;
    if (update == null) return next();
    const stored = params?.targetAccess?.clientData;
    if (stored == null || typeof stored !== 'object' || stored.cmc == null) return next();
    // A reach access keeps what the accepting core admitted at its creation
    // (read only, this core's maxTtl, the three forbids): only the personal
    // access changes its permissions or its expiry. The plugin's own
    // narrowing goes through the mall; deletion stays allowed.
    const role = (stored.cmc as { role?: unknown } | null)?.role;
    const isPersonal = (context?.access as { isPersonal?: () => boolean } | null | undefined)?.isPersonal?.() === true;
    if (role === C.ROLE_REACH_CHILD && !isPersonal &&
        (update.permissions !== undefined || update.expires !== undefined || update.expireAfter !== undefined)) {
      return next(deps.errors.forbidden(
        'The permissions and the expiry of a reach access are changed by the account owner only',
        { id: CmcErrorIds.REACH_CHILD_UPDATE_REFUSED }
      ));
    }
    if (update.clientData === undefined) return next();
    const sent = update.clientData;
    const removes = sent === null || (typeof sent === 'object' && Object.prototype.hasOwnProperty.call(sent, 'cmc'));
    if (!removes) return next();
    return next(deps.errors.invalidOperation(
      'clientData.cmc cannot be removed from an access managed by the CMC plugin',
      { id: CmcErrorIds.CLIENTDATA_CMC_FORBIDDEN }
    ));
  };
}

/**
 * accesses.create / accesses.update post-hook: per-app appScope lazy provisioning.
 *
 * The reserved parents under `:_cmc:` are pre-provisioned at user
 * creation by `provisioning.ts` (best effort; ensured again here). Per-app
 * sub-trees under `:_cmc:apps:<app-code>` were historically created on
 * demand at CMC-acceptance time (see the `provisioning.ts` header). The OAuth-grant
 * flow used by doctor-dashboard never reaches an acceptance event
 * before the first invite, so the per-app *root* `:_cmc:apps:<app-code>`
 * is missing when downstream `streams.create` for a child of it runs,
 * producing `unknown-referenced-resource`.
 *
 * This hook runs AFTER `createAccess` / `snapshotAndApplyUpdate` so
 * `result.access.permissions` is the post-state. It scans those perms
 * for any `streamId` resolving to a valid app-code via `getAppCode()`
 * and pre-creates the leaf `:_cmc:apps:<app-code>` as a child of
 * `:_cmc:apps` through the mall (createUnderReservedParent), bypassing
 * api-server middleware and the access's own stream permissions, the same
 * pattern `provisioning.ts:provisionUserStreams` uses.
 *
 * Deep app sub-trees (`:_cmc:apps:<app>:chats:*` /
 * `:_cmc:apps:<app>:<...>:collectors:*`) keep their on-demand-at-
 * acceptance-time behaviour: this hook only provisions the leaf root.
 *
 * Provisioning failures are logged but do NOT fail the access response:
 * the access already exists, surfacing an error here would confuse the
 * caller (access stored but response 5xx). If the stream truly can't be
 * created, the caller's first `streams.create` against the child will
 * surface the same downstream error, matching pre-fix behaviour, not
 * worse.
 */

type MallStreamsOnly = { streams: import('./_types.ts').MallStreamsLike };

type ProvisionLogger = {
  debug?: (msg: string, ...rest: unknown[]) => void;
  warn?: (msg: string, ...rest: unknown[]) => void;
};

type ProvisionDeps = {
  mall: MallStreamsOnly;
  logger?: ProvisionLogger;
};

// Matches the slug.ts SLUG_PIECE_RE: a permission on an app-code
// segment is only allowed to provision a stream whose name passes the
// same shape check the rest of the plugin uses for slug pieces.
const APP_CODE_RE = /^[a-z0-9-]+$/;
const RESERVED_APP_SEGMENTS = new Set(C.APP_RESERVED_SEGMENTS);

/**
 * Extract the set of `:_cmc:apps:<app-code>` leaf stream-ids that this
 * permission list authorises and which therefore need to exist. Walks
 * each perm's streamId through `getAppCode()`; a non-empty result that
 * passes APP_CODE_RE and isn't a reserved sub-segment is added.
 *
 * Returns a deduped Set so callers can iterate without rework.
 */
function extractAppScopeLeavesToProvision (permissions: Array<{ streamId?: unknown }>): Set<string> {
  const targets = new Set<string>();
  if (!Array.isArray(permissions)) return targets;
  for (const perm of permissions) {
    const sid = perm?.streamId;
    if (typeof sid !== 'string') continue;
    const appCode = C.getAppCode(sid);
    if (appCode == null || appCode === '') continue;
    if (RESERVED_APP_SEGMENTS.has(appCode)) continue;
    if (!APP_CODE_RE.test(appCode)) continue;
    targets.add(C.NS_APPS + ':' + appCode);
  }
  return targets;
}

function createAccessProvisionAppScopeHook (deps: ProvisionDeps): Middleware {
  return async function cmcAccessProvisionAppScopeHook (context, params, result, next) {
    const userId = context?.user?.id;
    const access = result?.access;
    if (userId == null || access == null) return next();

    const targets = extractAppScopeLeavesToProvision(Array.isArray(access.permissions) ? access.permissions : []);
    if (targets.size === 0) return next();

    // The leaf is created as a child of `:_cmc:apps`, which only exists
    // once the reserved tree has been provisioned. On a grant-first
    // account (an access minted before any other CMC operation) that
    // parent is absent and every leaf create below fails with
    // `unknown-referenced-resource`: the same read-first class of gap
    // as open-pryv.io#111, reached through the access path. Ensure the
    // tree first (memoised + probe-guarded, so this is nearly free).
    try {
      await ensureReservedParentsOnce(deps, userId);
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc: failed to ensure reserved parents before app-scope provisioning', {
        userId,
        error: String((err as Error)?.message || err),
      });
    }

    for (const streamId of targets) {
      const appCode = C.getAppCode(streamId);
      const payload: Record<string, unknown> & { id: string } = {
        id: streamId,
        parentId: C.NS_APPS,
        name: appCode,
        clientData: { cmc: { kind: 'app-scope-root', autoProvisioned: true } },
      };
      if (access.id != null) {
        payload.createdBy = access.id;
        payload.modifiedBy = access.id;
      }
      try {
        // `:_cmc:apps` removed after the memo was set: recreated, then retried once.
        await createUnderReservedParent(deps, userId, payload);
        deps.logger?.debug?.('cmc: provisioned app-scope root', {
          userId, streamId, accessId: access.id,
        });
      } catch (err: unknown) {
        if (provisioning.isAlreadyExistsError(err)) {
          deps.logger?.debug?.('cmc: app-scope root already present', { userId, streamId });
          continue;
        }
        deps.logger?.warn?.('cmc: failed to provision app-scope root', {
          userId,
          streamId,
          accessId: access.id,
          error: (err as Error)?.message || err,
        });
        // Intentional: continue rather than abort. See docstring.
      }
    }

    next();
  };
}

/**
 * events.create hook: provision the app scope an accept / refuse trigger is
 * written on.
 *
 * `consent/accept-cmc` / `consent/refuse-cmc` land on the accepter's own
 * `:_cmc:apps:<app>[:<path>]` stream. Nothing else creates that stream for an
 * accepter whose grants never referenced the app, so the trigger would fail
 * the stream check with `unknown-referenced-resource`, naming a stream rather
 * than the cause, for every participant of that app. The accept itself
 * already provisions anchors and a data-grant under that scope; creating the
 * empty scope on the way is strictly less.
 *
 * Only for PERSONAL tokens: an app token that lacks the stream must not have
 * it created for it. Non-fatal: on failure the stream check reports as before.
 * Must run before the stream existence check (it ensures the reserved
 * parents itself).
 */
function createEnsureAcceptScopeHook (deps: ProvisionDeps): Middleware {
  return async function cmcEnsureAcceptScope (context, params, _result, next) {
    const userId = context?.user?.id;
    // Runs before the stream existence check and before `context.newEvent`
    // is set (applyPrerequisitesForCreation): read the event from the call
    // params.
    const newEvent = (context?.newEvent ?? params) as MethodContext['newEvent'] | null | undefined;
    if (userId == null || newEvent == null) return next();
    if (newEvent.type !== C.ET_ACCEPT && newEvent.type !== C.ET_REFUSE) return next();
    // A write the content validation will reject must leave nothing behind.
    if (!validators.validate(newEvent.type, newEvent.content).valid) return next();

    const access = context.access as { id?: string; type?: string; isPersonal?: () => boolean } | undefined;
    const isPersonal = typeof access?.isPersonal === 'function'
      ? access.isPersonal()
      : access?.type === 'personal';
    if (!isPersonal) return next();

    const streamIds: string[] = Array.isArray(newEvent.streamIds) ? newEvent.streamIds : [];
    const scopes = streamIds.filter((id) => typeof id === 'string' && isProvisionableAppScope(id));
    if (scopes.length === 0) return next();

    try {
      await ensureReservedParentsOnce(deps, userId);
    } catch (err: unknown) {
      deps.logger?.warn?.('cmc: failed to ensure reserved parents before accept-scope provisioning', {
        userId,
        error: String((err as Error)?.message || err),
      });
    }

    for (const scopeStreamId of scopes) {
      for (const streamId of anchorStreams.scopeAncestors(scopeStreamId)) {
        const payload: Record<string, unknown> & { id: string } = {
          id: streamId,
          parentId: streamId.substring(0, streamId.lastIndexOf(':')),
          name: streamId.split(':').pop() ?? streamId,
          clientData: { cmc: { kind: 'app-scope', autoProvisioned: true } },
        };
        if (access?.id != null) {
          payload.createdBy = access.id;
          payload.modifiedBy = access.id;
        }
        try {
          await createUnderReservedParent(deps, userId, payload);
          deps.logger?.debug?.('cmc: provisioned accept scope', { userId, streamId });
        } catch (err: unknown) {
          if (provisioning.isAlreadyExistsError(err)) continue;
          deps.logger?.warn?.('cmc: failed to provision accept scope', {
            userId,
            streamId,
            error: String((err as Error)?.message || err),
          });
          break;
        }
      }
    }
    next();
  };
}

/**
 * True for a `:_cmc:apps:<app>[:<path>]` id the user may create: a valid,
 * non-reserved app code and no plugin-owned `chats` / `collectors` segment.
 */
function isProvisionableAppScope (streamId: string): boolean {
  if (!C.isUserCreatableStreamId(streamId)) return false;
  const appCode = C.getAppCode(streamId);
  if (appCode == null || appCode === '' || RESERVED_APP_SEGMENTS.has(appCode) || !APP_CODE_RE.test(appCode)) return false;
  // Every segment must be a plain slug (the shape `streams.create` gives ids),
  // so a provisioned id can never break later stream queries.
  return streamId.split(':').slice(3).every((segment) =>
    !RESERVED_APP_SEGMENTS.has(segment) && SCOPE_SEGMENT_RE.test(segment));
}
const SCOPE_SEGMENT_RE = /^[a-z0-9-]{1,100}$/;

export {
  createEnsureAcceptScopeHook,
  createCmcContentValidationHook,
  createMembershipOfferHook,
  createMemberRevokeWriteGuardHook,
  createAccessUpdateStampGuardHook,
  memberChildStamp,
  createStreamCreateReservedRootHook,
  createStreamUpdateReservedRootHook,
  createStreamDeleteReservedRootHook,
  isReservedParentId,
  createEnsureReservedParentsHook,
  streamsParamReferencesCmc,
  _resetEnsuredUsersMemo,
  createCounterpartyFromStampingHook,
  createChatServerOwnedFieldsHook,
  isStampIdentity,
  isPseudonymSentBy,
  isForwardedSentBy,
  forwardedSentByOf,
  chatEventForReader,
  createCounterpartyFeatureGateHook,
  createEventUpdateGuardHook,
  createEventDeleteGuardHook,
  createInternalWriteGuardHook,
  createAccessCreateForgePreventionHook,
  createReachChildCreatedHook,
  createAccessUpdateForgePreventionHook,
  createAccessReservedNameGuardHook,
  createAccessProvisionAppScopeHook,
  extractAppScopeLeavesToProvision,
};
