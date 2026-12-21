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
 * accepting account, made through the consent grant.
 *
 * Both need `cmc:reach:enabled` on this core and an access that may reach
 * relationships (`relationshipReach: allowed`, or the personal access); for an
 * access of OAuth lineage its consent grant is judged too, read live (see
 * cmc/src/reachRoster.ts).
 */

import type { MethodNext as Next, ResultBag } from './_types.ts';
import type { MethodContext } from 'business/src/MethodContext.ts';
import { factory as errors, APIError } from 'errors';
import { getConfig } from '@pryv/boiler';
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

type Api = { register: (...args: unknown[]) => void };
type ConfigLike = { get: (key: string) => unknown };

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

export default async function (api: Api) {
  const config = await getConfig() as unknown as ConfigLike;

  api.register('cmc.reachRoster',
    basicAccessAuthorizationCheck,
    getParamsValidation(methodsSchema.roster.params),
    async function reachRosterMethod (context: MethodContext, params: RosterParams, result: ResultBag, next: Next) {
      try {
        const mall = await buildMallForCmc();
        const authority = await authorityOf(context, config, mall);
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
}

export { isLocalCounterpartyFor, authorityOf };
