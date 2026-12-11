/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { MethodContext } from 'business/src/MethodContext.ts';
import type { NormalizedCondition, StreamGroup, StreamCondition, EventMatchQuery } from 'utils';
const require = createRequire(import.meta.url);
const eventsGetUtils = require('./eventsGetUtils.ts');
const { validateAndNormalizeConditions } = require('storages/shared/contentQueryConditions.ts');
const errors = require('errors').factory;
const sharedSecrets = require('shared-secrets');
const { storeDataUtils } = require('mall');

/**
 * Resolve a raw notification scope query into the prepared form the
 * NotificationEngine matches against.
 *
 * Stream resolution reuses the `events.get` stream-query middleware
 * (permission check + `*`-replacement + forced/forbidden streams + recursive
 * expansion + hidden streams, STREAM_PREP_STEPS below; the plugins' read
 * guards as a refusal of a scope naming a plugin-internal stream), so a scope is bound to what the registering token can read and
 * matches streams recursively, as `events.get` does. A scope with no `streams`
 * defaults to `[{ any: ['*'] }]`, which the permission step keeps for a token
 * that reads `*` and otherwise replaces with the token's readable permission
 * streams: a content/type-only scope is therefore implicitly bounded to the
 * token's readable streams (never an over-broad match).
 *
 * `content` / `clientData` are validated + normalized with the same validator
 * `events.get` uses.
 */

type RawScopeQuery = {
  streams?: unknown;
  types?: string[];
  content?: unknown;
  clientData?: unknown;
  state?: string;
  accessIds?: string[]; // accesses-kind only
};

const { isCmcInternalStreamId } = require('cmc');
const { isDelegationInternalStreamId } = require('delegation');

/**
 * Whether `id` lies in the CMC or the account-delegation plugin-internal
 * subtree, its do-not-expand marker (a trailing `!`: the stream alone, not its
 * children) left out first.
 */
function isPluginInternalStreamId (id: unknown): boolean {
  if (typeof id !== 'string') return false;
  const bare = id.endsWith('!') ? id.slice(0, -1) : id;
  return isCmcInternalStreamId(bare) || isDelegationInternalStreamId(bare);
}

/**
 * The plugins' read guards of events.get, as a refusal: a scope naming a
 * plugin-internal stream (bare id, `streamId`, `any` or `all`) is refused,
 * since a scope's match (and its content conditions) would tell about
 * records events.get never returns. A `not` on one excludes nothing that could
 * match anyway and is accepted.
 */
function refusePluginInternalStreams (_context: MethodContext, params: { streams?: unknown }, _result: unknown, next: (err?: unknown) => void) {
  const named: unknown[] = [];
  for (const s of Array.isArray(params.streams) ? params.streams : [params.streams]) {
    if (s != null && typeof s === 'object') {
      const q = s as { streamId?: unknown; any?: unknown; all?: unknown };
      named.push(q.streamId, ...(Array.isArray(q.any) ? q.any : [q.any]), ...(Array.isArray(q.all) ? q.all : [q.all]));
    } else {
      named.push(s);
    }
  }
  if (named.some(isPluginInternalStreamId)) {
    return next(errors.invalidParametersFormat('A notification scope cannot name a plugin-internal stream.', 'streams'));
  }
  next();
}

const STREAM_PREP_STEPS = [
  eventsGetUtils.coerceStreamsParam,
  refusePluginInternalStreams,
  eventsGetUtils.applyDefaultsForRetrieval,
  eventsGetUtils.transformArrayOfStringsToStreamsQuery,
  eventsGetUtils.validateStreamsQueriesAndSetStore,
  eventsGetUtils.streamQueryCheckPermissionsAndReplaceStars,
  eventsGetUtils.streamQueryAddForcedAndForbiddenStreams,
  eventsGetUtils.streamQueryExpandStreams,
  eventsGetUtils.streamQueryAddHiddenStreams
];

const noopTracing = { startSpan () {}, finishSpan () {}, setError () {} };

function runStep (
  step: (c: MethodContext, p: unknown, r: unknown, n: (e?: unknown) => void) => void,
  context: MethodContext, params: unknown, result: unknown
): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      // An async step that throws rejects its promise instead of calling back:
      // without this the preparation would wait forever.
      const returned = step(context, params, result, (err?: unknown) => (err != null ? reject(err) : resolve())) as unknown;
      if (returned != null && typeof (returned as Promise<unknown>).then === 'function') (returned as Promise<unknown>).then(undefined, reject);
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Flatten the expanded `arrayOfStreamQueriesWithStoreId` into matcher groups.
 * The expansion answers in-store ids; a change signal carries the ids as the
 * API shows them (`:_managed:usage`), so the ids of a store other than the
 * local and account ones (whose ids are the API's) are written back with their
 * store prefix: without it, a scope on such a store never matched.
 */
function toStreamGroups (items: Array<{ any?: string[]; not?: string[]; storeId?: string; and?: Array<{ any?: string[]; not?: string[]; storeId?: string }> }>): StreamGroup[] {
  const groups: StreamGroup[] = [];
  const full = (ids: string[], storeId: string | undefined) => storeId == null ? ids : ids.map((id) => storeDataUtils.getFullItemId(storeId, id));
  for (const item of items ?? []) {
    const conditions: StreamCondition[] = [];
    if (Array.isArray(item.any) && item.any.length > 0) conditions.push({ any: full(item.any, item.storeId) });
    if (Array.isArray(item.and)) {
      for (const sub of item.and) {
        if (Array.isArray(sub.any) && sub.any.length > 0) conditions.push({ any: full(sub.any, sub.storeId ?? item.storeId) });
        if (Array.isArray(sub.not) && sub.not.length > 0) conditions.push({ not: full(sub.not, sub.storeId ?? item.storeId) });
      }
    }
    if (Array.isArray(item.not) && item.not.length > 0) conditions.push({ not: full(item.not, item.storeId) });
    if (conditions.length > 0) groups.push(conditions);
  }
  // Streams that resolved to nothing (no readable stream, an `all` entry that
  // cannot hold) match no event, as in events.get. An empty list would read as
  // "no stream filter" to the matcher, so it gets a group no event satisfies.
  if (groups.length === 0) return [[{ any: [] }]];
  return groups;
}

/**
 * Prepare a raw scope query for the NotificationEngine. Throws (via the
 * events.get validators) on an invalid or unauthorized stream query.
 */
async function prepareScopeQuery (context: MethodContext, rawScope: RawScopeQuery): Promise<EventMatchQuery> {
  await eventsGetUtils.init();
  // A copy: the steps rewrite the stream queries in place (store id, forbidden
  // streams), and the raw query is prepared again on every stream or access
  // change, where the rewritten form fails validation and the scope was dropped.
  const params: { streams?: unknown; state?: string; arrayOfStreamQueriesWithStoreId?: unknown[] } = {
    streams: structuredClone(rawScope.streams),
    state: rawScope.state
  };
  const result = {};

  // Run the prep steps with a no-op tracer to avoid the MethodContext `tracing`
  // getter's noisy null-substitution. Save/restore the RAW `_tracing` field
  // (not via the getter, which would log when null) so that, when called
  // inside a real traced method (e.g. webhooks.create), the live tracer is
  // preserved for downstream steps/audit.
  const rawCtx = context as unknown as { _tracing: unknown };
  const savedTracing = rawCtx._tracing;
  const savedAccept = context.acceptStreamsQueryNonStringified;
  context.tracing = noopTracing as unknown as MethodContext['tracing'];
  context.acceptStreamsQueryNonStringified = true;
  try {
    for (const step of STREAM_PREP_STEPS) {
      await runStep(step, context, params, result);
    }
  } finally {
    rawCtx._tracing = savedTracing;
    context.acceptStreamsQueryNonStringified = savedAccept;
  }

  const prepared: EventMatchQuery = {
    streams: toStreamGroups(params.arrayOfStreamQueriesWithStoreId as Parameters<typeof toStreamGroups>[0])
  };
  if (Array.isArray(rawScope.types) && rawScope.types.length > 0) prepared.types = rawScope.types;
  if (rawScope.content != null) prepared.content = validConditions(rawScope.content, 'content');
  // Same rule as events.get: on shared-secret items, conditions on readable metadata only.
  const refusal = sharedSecrets.contentQueryRefusal(params.arrayOfStreamQueriesWithStoreId, prepared.content, errors);
  if (refusal != null) throw refusal;
  if (rawScope.clientData != null) prepared.clientData = validConditions(rawScope.clientData, 'clientData');
  return prepared;
}

/** The normalized conditions, or the refusal events.get answers for them (`invalid-parameters-format`). */
function validConditions (raw: unknown, field: 'content' | 'clientData'): NormalizedCondition[] {
  try {
    return validateAndNormalizeConditions(raw, field) as NormalizedCondition[];
  } catch (e) {
    throw errors.invalidParametersFormat((e as Error).message, field);
  }
}

/**
 * Prepare an `accesses`-kind scope. Watching access changes is gated on a
 * PERSONAL access (it exposes account-wide access lifecycle, not per-stream
 * data) rather than per-stream read permission, so the events.get per-stream
 * pipeline is NOT reused for authorization. The optional `streams` filter (used
 * to match an access's permission streamIds) is expanded only when provided
 * (no `*` default); `types` and `accessIds` pass through. At least one
 * dimension is required.
 */
async function prepareAccessScopeQuery (context: MethodContext, rawScope: RawScopeQuery & { accessIds?: string[] }): Promise<EventMatchQuery> {
  if (!context.access?.isPersonal?.()) {
    throw errors.forbidden('Watching access changes requires a personal access.');
  }
  const hasStreams = rawScope.streams != null;
  const hasTypes = Array.isArray(rawScope.types) && rawScope.types.length > 0;
  const hasAccessIds = Array.isArray(rawScope.accessIds) && rawScope.accessIds.length > 0;
  if (!hasStreams && !hasTypes && !hasAccessIds) {
    throw errors.invalidRequestStructure('An accesses scope requires at least one of: streams, types, accessIds.');
  }
  const prepared: EventMatchQuery = {};
  if (hasStreams) {
    const streamsPrepared = await prepareScopeQuery(context, { streams: rawScope.streams, state: rawScope.state });
    prepared.streams = streamsPrepared.streams;
  }
  if (hasTypes) prepared.types = rawScope.types;
  if (hasAccessIds) prepared.accessIds = rawScope.accessIds;
  return prepared;
}

export { prepareScopeQuery, prepareAccessScopeQuery };
export type { RawScopeQuery };
