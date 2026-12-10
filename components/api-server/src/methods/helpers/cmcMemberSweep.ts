/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import * as cmc from 'cmc';
import { getConfig, getLogger } from '@pryv/boiler';
import { getUsersRepository } from 'business/src/users/index.ts';
import { peerFetch } from 'business/src/outbound/peerFetch.ts';
import { localFirstFetch } from './localDelivery.ts';
import { getStorageLayer } from 'storage';
import { buildBackgroundMallForCmc } from './cmcMall.ts';
import { selfIdentityHost } from './selfIdentityHost.ts';
import { cmcCounterpartyVerifier, cmcGrantConfirmer, cmcPeerPolicy } from './cmcCounterpartyVerifier.ts';
import { getPlatform } from 'platform';
import { getMall } from 'mall';
import { createStoredEventChangeNotifier, notifierByUserId } from './eventChangeNotifications.ts';

import type { MemberSweep } from 'cmc/src/memberSweep.ts';

/**
 * The identity this core presents to a counterparty for an account:
 * `{ username, host }`. Shared by the dispatch wiring (events.ts) and the
 * member sweep (this file). The host derivation is `selfIdentityHost`.
 * Throws when the account or its username cannot be read: every caller
 * turns that into a failure (a refused mint, a failed trigger), never a
 * made-up identity.
 */
async function cmcSelfIdentityFor (userId: string): Promise<{ username: string; host: string }> {
  const config = await getConfig();
  const usersRepository = await getUsersRepository();
  const user = await usersRepository.getUserById(userId);
  const username = user?.username;
  if (typeof username !== 'string' || username.length === 0) {
    throw new Error('cmc: no username for account ' + JSON.stringify(userId));
  }
  return { username, host: selfIdentityHost(config) };
}

/**
 * Where an account of this platform lives, for the CMC accept to judge a
 * member's stated account id (handleAccept, `memberAccountOf`): its id when
 * it is on this core; `onOtherCore` when the platform places it on another
 * core (whose id only that core knows); null when neither.
 */
async function cmcMemberAccountOf (username: string): Promise<{ userId: string } | { onOtherCore: true } | null> {
  const usersRepository = await getUsersRepository();
  const id = await usersRepository.getUserIdForUsername(username);
  if (typeof id === 'string' && id.length > 0) return { userId: id };
  const platform = await getPlatform();
  if (platform.isSingleCore) return null;
  const home = await platform.getUserCore(username);
  return home != null && home !== platform.coreId ? { onOtherCore: true } : null;
}

/**
 * The group-account sweep (cmc/src/memberSweep.ts), built once: it dispatches
 * the server-written offboarding records through the CMC dispatch with the
 * same deps as a trigger written by a client (minus the request-bound ones),
 * and reaches patient accounts through `sweepFetch` (in-process on this core,
 * else the guarded peer fetch, whose test transport seam routes it to the
 * in-process shim).
 */
let cached: MemberSweep | null = null;

/**
 * The API the sweep calls in-process: the one of the first method family that
 * built the sweep (the methods it calls are registered there). Null until then.
 */
let boundApi: unknown = null;

/**
 * The sweep's fetch: a patient account on this core is reached in-process
 * (localFirstFetch, as the accesses.delete hook does), through the API that
 * built the sweep (the application's, when the sweep was built without one),
 * any other through the guarded peer fetch.
 */
async function sweepFetch (url: string, init?: RequestInit): Promise<Response> {
  let api = boundApi;
  if (api == null) {
    const { getApplication } = await import('api-server/src/application.ts');
    api = getApplication().api;
  }
  return await sweepFetchFor({ api, storageLayer: await getStorageLayer() })(url, init);
}

/** The sweep's fetch over `app`'s API and storage. */
function sweepFetchFor (app: { api: unknown; storageLayer: unknown }): (url: string, init?: RequestInit) => Promise<Response> {
  // The API instance runs `call`, which its declared type leaves out.
  const api = app.api as Parameters<typeof localFirstFetch>[0];
  return localFirstFetch(api, app.storageLayer, peerFetch as (url: string, init?: RequestInit) => Promise<Response>);
}

/**
 * `api`: the API of the method family building the sweep (the first one given
 * is kept: every family of a worker registers on the same API).
 */
async function buildMemberSweep (api?: unknown): Promise<MemberSweep> {
  if (boundApi == null && api != null) boundApi = api;
  if (cached != null) return cached;
  // Runs outside any request (periodic pass, post-hooks, dispatch): nothing
  // is written for an account erased meanwhile.
  const mall = await buildBackgroundMallForCmc();
  const logger = getLogger('cmc:member-sweep');
  const config = await getConfig();
  const usersRepository = await getUsersRepository();
  const readMall = await getMall();
  // The sweep record lives on the membership's scope stream, which an app may
  // read: its status stamps notify the group's listeners like an API write.
  const notifyStored = createStoredEventChangeNotifier(
    (userId: string, eventId: string) => readMall.events.getOne(userId, eventId), getLogger('cmc:notify'));
  const dispatchDeps = {
    mall,
    fetch: sweepFetch,
    timeoutMs: 15_000,
    logger: getLogger('cmc:dispatch'),
    notifyEventChanged: notifierByUserId(notifyStored, (userId: string) => usersRepository.getUsernameForUserId(userId)),
    selfIdentityFor: cmcSelfIdentityFor,
    verifyCounterparty: cmcCounterpartyVerifier(),
    confirmGrant: cmcGrantConfirmer(),
    peerPolicy: cmcPeerPolicy(),
    memberAccountOf: cmcMemberAccountOf,
    // Nothing is queued for a loop that is off.
    enqueueRetries: config.get('cmc:retryLoop:enabled') === true,
  };
  const built: MemberSweep = cmc.createMemberSweep({
    mall,
    fetch: sweepFetch,
    timeoutMs: 15_000,
    logger,
    dispatch: cmc.dispatch.dispatch,
    dispatchDeps,
  });
  cached = built;
  return built;
}

export { buildMemberSweep, cmcSelfIdentityFor, cmcMemberAccountOf, sweepFetch, sweepFetchFor };
