/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Relationship reach (CMC), on the requesting account: `cmc.reachRoster`
 * lists the relationships the caller may reach, by ids that carry no
 * identity; `cmc.reachAccess` returns a short-lived read-only access on the
 * accepting account, made through the consent grant; `cmc.reachId` answers
 * the roster ids of one relationship named by its record event.
 *
 * All need `cmc:reach:enabled` on this core. The roster and the reach access
 * need an access that may reach relationships (`relationshipReach: allowed`,
 * or the personal access); for an access of OAuth lineage its consent grant is
 * judged too, read live (see cmc/src/reachRoster.ts). `cmc.reachId` needs the
 * read permission on the record event instead, and answers one 404 for every
 * refusal.
 */

import type { MethodNext as Next, ResultBag } from './_types.ts';
import type { MethodContext } from 'business/src/MethodContext.ts';
import { factory as errors, APIError } from 'errors';
import { getConfig, getLogger } from '@pryv/boiler';
import type { ConfigLike } from '@pryv/boiler';
import { getUsersLocalIndex } from 'storage';
import { normaliseHost } from 'business/src/outbound/peerIdentity.ts';
import { basicAccessAuthorizationCheck, getParamsValidation } from './helpers/commonFunctions.ts';
import { buildMallForCmc } from './helpers/cmcMall.ts';
import { selfIdentityHost } from './helpers/selfIdentityHost.ts';
import { cmcReachSettings } from './helpers/cmcReachSettings.ts';
import * as methodsSchema from '../schema/cmcReachMethods.ts';
import * as reachRoster from 'cmc/src/reachRoster.ts';
import type { ReachCaller, ReachAuthority } from 'cmc/src/reachRoster.ts';
import { CmcErrorIds } from 'cmc/src/errorIds.ts';
import { handleReachAccess } from 'cmc/src/handleReachAccess.ts';
import { clientFor as clusterKvClientFor } from 'messages/src/cluster_kv.ts';
import { cmcPeerPolicy } from './helpers/cmcCounterpartyVerifier.ts';
import { createMemberMintRegistry } from 'cmc/src/memberMintRegistry.ts';
import { peerFetch } from 'business/src/outbound/peerFetch.ts';
import { createId as cuid } from '@paralleldrive/cuid2';
import { canReadEvent } from 'business/src/accesses/canReadEvent.ts';
import type { CanReadEventAccess } from 'business/src/accesses/canReadEvent.ts';

type Api = { register: (...args: unknown[]) => void };

function asApiError (err: unknown) {
  return err instanceof APIError ? err : errors.unexpectedError(err);
}

function userIdOf (context: MethodContext): string {
  const id = context.user?.id;
  if (id == null) throw errors.unexpectedError('cmc reach: method called without a loaded user');
  return id;
}

/**
 * Whether a counterparty is hosted on this core: the same identity host as
 * this platform AND its name resolves on this core's local users index.
 * Unknown, or a failing lookup, is false.
 */
function isLocalCounterpartyFor (config: ConfigLike) {
  return async function isLocalCounterparty (counterparty: { username: string; host: string }): Promise<boolean> {
    try {
      if (normaliseHost(counterparty.host) !== normaliseHost(selfIdentityHost(config))) return false;
      const index = await getUsersLocalIndex();
      const found = await index.resolveName(counterparty.username.toLowerCase());
      return typeof found?.userId === 'string' && found.userId.length > 0;
    } catch (_e) {
      return false;
    }
  };
}

/** The calling access and its principal, judged; the refusals as API errors. */
async function authorityOf (context: MethodContext, config: ConfigLike, mall: Awaited<ReturnType<typeof buildMallForCmc>>): Promise<ReachAuthority> {
  if (!cmcReachSettings(config).enabled) {
    throw errors.invalidOperation('Relationship reach is not enabled on this core.', { id: CmcErrorIds.REACH_DISABLED });
  }
  const userId = userIdOf(context);
  const caller = context.access as unknown as ReachCaller | null;
  if (caller == null || typeof caller.canReachRelationships !== 'function') {
    throw errors.forbidden('This access may not reach relationships.', { id: CmcErrorIds.REACH_FORBIDDEN });
  }
  const authority = await reachRoster.reachAuthorityOf(caller, {
    readAccess: async (accessId: string) => {
      const row = mall.accesses.getOne != null
        ? await mall.accesses.getOne(userId, { id: accessId })
        : ((await mall.accesses.get(userId, {})) ?? []).find((a) => a?.id === accessId) ?? null;
      return row as Awaited<ReturnType<reachRoster.AuthorityDeps['readAccess']>>;
    },
  });
  if (authority == null) {
    throw errors.forbidden('This access may not reach relationships.', { id: CmcErrorIds.REACH_FORBIDDEN });
  }
  return authority;
}

type RosterParams = { scope?: string; limit?: number | string; after?: string };
type AccessParams = { id: string; scope?: string; permissions?: Array<{ streamId: string; level: string }>; expireAfter?: number };
type BudgetKv = {
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: unknown, opts?: { ttlMs?: number; ifEquals?: unknown }) => Promise<boolean>;
};

/**
 * The application a reach access is for, from server-owned values only: for
 * an access of OAuth lineage the client of its consent grant and the
 * registered display name of the client stamp; else the calling access's
 * name, or `personal`.
 */
function actorOf (context: MethodContext, authority: ReachAuthority): { name: string; clientId?: string } {
  const access = context.access as unknown as { name?: unknown; isPersonal?: () => boolean; clientData?: { oauth?: { client?: { name?: unknown } | null } | null } | null } | null;
  // Display text: runs of whitespace (tabs, double spaces) as one space.
  const tidy = (value: unknown): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 200).trim() : '');
  if (authority.clientId != null) {
    const stamped = tidy(access?.clientData?.oauth?.client?.name);
    return { name: stamped.length > 0 ? stamped : authority.clientId, clientId: authority.clientId };
  }
  if (access?.isPersonal?.() === true) return { name: 'personal' };
  const own = tidy(access?.name);
  return { name: own.length > 0 ? own : 'access' };
}

/**
 * The API error of a refused reach access: its status, `data.id` (and data),
 * and `Retry-After` when there is one. 429 / 503 / 502 are built from the
 * factory's 429 and 503 kinds (neither takes a `data`).
 */
function reachError (outcome: { status: number; id: string; message: string; data?: Record<string, unknown>; retryAfterSeconds?: number }) {
  const data = { id: outcome.id, ...(outcome.data ?? {}) };
  if (outcome.status === 403) return errors.forbidden(outcome.message, data);
  if (outcome.status === 400) return errors.invalidOperation(outcome.message, data);
  const err = outcome.status === 429
    ? errors.tooManyRequests(outcome.message, outcome.retryAfterSeconds ?? 1)
    : errors.apiUnavailable(outcome.message);
  const e = err as unknown as { httpStatus: number; data?: Record<string, unknown>; httpHeaders?: Record<string, string> };
  e.httpStatus = outcome.status;
  e.data = { ...(e.data ?? {}), ...data };
  if (outcome.retryAfterSeconds != null) e.httpHeaders = { ...(e.httpHeaders ?? {}), 'Retry-After': String(outcome.retryAfterSeconds) };
  return err;
}

/** One audit row per reach access outcome (the pattern of the OAuth rows). */
async function auditReach (config: ConfigLike, action: 'cmc.reach.minted' | 'cmc.reach.reused' | 'cmc.reach.refused', userId: string | undefined,
  callerAccessId: string | null, record: Record<string, unknown>): Promise<void> {
  try {
    if (config.get('audit:active') !== true) return;
    const auditSingleton = (await import('audit')).default;
    const AC = auditSingleton.CONSTANTS;
    const time = Date.now() / 1000;
    const streamIds: string[] = [];
    if (callerAccessId != null) streamIds.push(AC.ACCESS_STREAM_ID_PREFIX + callerAccessId);
    streamIds.push(AC.ACTION_STREAM_ID_PREFIX + action);
    await auditSingleton.eventForUser(action === 'cmc.reach.refused' ? undefined : userId, {
      id: cuid(),
      createdBy: 'system',
      modifiedBy: 'system',
      streamIds,
      time,
      endTime: time,
      created: time,
      modified: time,
      trashed: false,
      type: 'audit-log/cmc-reach',
      content: { action, source: { name: 'cmc' }, record: { ...record, callerAccessId } },
    }, action);
  } catch (_e) {
    // An audit-backend failure must not deny the call.
  }
}

export default async function (api: Api) {
  const config = await getConfig() as unknown as ConfigLike;
  let kv: BudgetKv | null = null;
  const kvOf = (): BudgetKv => (kv ??= clusterKvClientFor() as BudgetKv);
  // A second budget registry: its own key prefixes, keyed by the account and the principal.
  const registry = createMemberMintRegistry({
    limits: () => {
      const s = cmcReachSettings(config);
      return { mint: { burst: s.mintBurst, perMinute: s.ratePerMinute }, ask: { burst: s.askBurst, perMinute: s.askRatePerMinute } };
    },
    maxInFlightPerMembership: 1,
    keyPrefixes: { mint: 'cmc-reach-mint/', ask: 'cmc-reach-ask/', chat: 'cmc-reach-chat/' },
    store: {
      get: (key: string) => kvOf().get(key),
      set: (key: string, value: unknown, opts?: { ttlMs?: number; ifEquals?: unknown }) => kvOf().set(key, value, opts),
    },
    logger: getLogger('cmc:reach-budget'),
  });

  api.register('cmc.reachAccess',
    basicAccessAuthorizationCheck,
    getParamsValidation(methodsSchema.access.params),
    async function reachAccessMethod (context: MethodContext, params: AccessParams, result: ResultBag, next: Next) {
      const userId = context.user?.id ?? undefined;
      const callerAccessId = typeof context.access?.id === 'string' ? context.access.id : null;
      try {
        const mall = await buildMallForCmc();
        let authority: ReachAuthority;
        try {
          authority = await authorityOf(context, config, mall);
        } catch (err) {
          await auditReach(config, 'cmc.reach.refused', userId, callerAccessId, { entryId: params.id, reason: (err as { data?: { id?: unknown } })?.data?.id ?? 'refused' });
          throw err;
        }
        const settings = cmcReachSettings(config);
        const outcome = await handleReachAccess({
          userId: userIdOf(context),
          authority,
          actor: actorOf(context, authority),
          input: params,
          deps: {
            mall,
            fetch: peerFetch,
            timeoutMs: 15_000,
            settings,
            registry,
            isLocalCounterparty: isLocalCounterpartyFor(config),
            peerPolicy: cmcPeerPolicy(),
            logger: getLogger('cmc:reach-access'),
          } as Parameters<typeof handleReachAccess>[0]['deps'],
        });
        if (!outcome.ok) {
          await auditReach(config, 'cmc.reach.refused', userId, callerAccessId, outcome.audit);
          return next(reachError(outcome));
        }
        await auditReach(config, outcome.reused ? 'cmc.reach.reused' : 'cmc.reach.minted', userId, callerAccessId, outcome.audit);
        result.access = outcome.access;
        result.reused = outcome.reused;
        next();
      } catch (err) {
        next(asApiError(err));
      }
    }
  );

  api.register('cmc.reachRoster',
    basicAccessAuthorizationCheck,
    getParamsValidation(methodsSchema.roster.params),
    async function reachRosterMethod (context: MethodContext, params: RosterParams, result: ResultBag, next: Next) {
      try {
        const mall = await buildMallForCmc();
        const authority = await authorityOf(context, config, mall);
        // One ask token of the principal (the roster reads every relationship
        // record and access of the account).
        const ask = await registry.reserve('ask', userIdOf(context) + '/' + authority.principal.key);
        if (!ask.ok) {
          return next(reachError({ status: 429, id: CmcErrorIds.REACH_RATE_LIMITED, message: 'Too many reach requests; retry later.', retryAfterSeconds: ask.retryAfterSeconds }));
        }
        const page = await reachRoster.buildRoster({
          mall: mall as unknown as reachRoster.RosterDeps['mall'],
          isLocalCounterparty: isLocalCounterpartyFor(config),
        }, userIdOf(context), authority, { scope: params.scope, limit: params.limit, after: params.after });
        result.scopes = page.scopes;
        result.entries = page.entries;
        result.next = page.next;
        next();
      } catch (err) {
        next(asApiError(err));
      }
    }
  );

  // The roster ids of one relationship, named by its record event. Judged by
  // the record's own read permission (the rule of events.getOne), not by
  // `relationshipReach`; one 404 for every refusal, and no accesses read, no
  // key and no index lookup before the caller is known to read the record.
  api.register('cmc.reachId',
    basicAccessAuthorizationCheck,
    getParamsValidation(methodsSchema.id.params),
    async function reachIdMethod (context: MethodContext, params: { relationshipEventId: string }, result: ResultBag, next: Next) {
      const notFound = () => errors.unknownResource('relationship', params.relationshipEventId);
      try {
        if (!cmcReachSettings(config).enabled) {
          return next(errors.invalidOperation('Relationship reach is not enabled on this core.', { id: CmcErrorIds.REACH_DISABLED }));
        }
        const userId = userIdOf(context);
        const caller = context.access as unknown as (ReachCaller & CanReadEventAccess) | null;
        if (caller == null || typeof caller.isPersonal !== 'function') return next(notFound());
        const principal = reachRoster.reachPrincipalOf(caller);
        if (principal == null) return next(notFound());
        // One ask token of the principal, before the event is read: a prober
        // is paced before it touches storage.
        const ask = await registry.reserve('ask', userId + '/' + principal.key);
        if (!ask.ok) {
          return next(reachError({ status: 429, id: CmcErrorIds.REACH_RATE_LIMITED, message: 'Too many reach requests; retry later.', retryAfterSeconds: ask.retryAfterSeconds }));
        }
        const mall = await buildMallForCmc();
        const entry = await reachRoster.lookupEntry({
          mall: mall as unknown as reachRoster.RosterDeps['mall'],
          isLocalCounterparty: isLocalCounterpartyFor(config),
          canRead: (event: unknown) => canReadEvent(caller, event as Parameters<typeof canReadEvent>[1]),
        }, userId, params.relationshipEventId, reachRoster.launchRestrictionOf(caller));
        if (entry == null) return next(notFound());
        result.entry = entry;
        next();
      } catch (err) {
        next(asApiError(err));
      }
    }
  );
}

export { isLocalCounterpartyFor, authorityOf };
