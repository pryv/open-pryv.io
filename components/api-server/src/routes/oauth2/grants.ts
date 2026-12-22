/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2 glue: the durable consent records (data-grants) and the session
 * minted at /oauth2/authorize/accept.
 *
 * Two kinds of grant, created and updated through the API on the user's
 * behalf (consent record, history, validation):
 *   - CMC (app-account clients): the CMC data-grant, created by a real
 *     `consent/accept-cmc` on the first authorization, joined on
 *     re-authorization;
 *   - registry clients: a data-grant named after the client, with no expiry.
 * The short-TTL session is then minted from the user's granted subset.
 */

import type { ConsentTrigger } from '../consentPoll.ts';
import type { Ctx, CmcOffer, DataGrant, GlueEnv } from './types.ts';
import type { Permission } from 'business/src/types/public.ts';
import { mergeStreamPermissions, PermissionMergeConflictError, withoutUnknownFeatures } from 'business/src/accesses/permissionSet.ts';
// Tree-aware consent guard: closes the hierarchical-masking gap that the
// pure entry-subset check (checkConsentGrant, run at /accept) cannot see.
import { assertGrantedWithinOffer, accessLogicResolver } from 'business/src/accesses/consentEffectiveGuard.ts';
import { sessionChainOf, REQUEST_NO_REACH } from 'oauth2/src/consentComposition.ts';
// The teardown accesses.delete uses (webhooks, aliases, index, scrub, cache).
import { deleteAccessChainRecorded } from '../../methods/helpers/accessWriteAudit.ts';
// Wire ids carry a version serial; storage reads by the base id.
import { accessBaseId, parseAccessRef } from 'business/src/accesses/refs.ts';
// Outcome-driven CMC consent poll: keys on the trigger's terminal status so a
// transient data-grant about to be rolled back on a peer refusal is never
// observed as a success. See consentPoll.ts.
import { awaitConsentOutcome } from '../consentPoll.ts';
import { withSessionSelfRevoke, samePermissionKeys, REGISTRY_GRANT_PREFIX, REGISTRY_GRANT_DEVICE } from './types.ts';
import { effectiveSessionPermissions } from '../../methods/helpers/oauthSessionReconcile.ts';
import * as storages from 'storages';
import { getClient, getRevokedAt, issuedBeforeClientRevoke, REVOKE_CLOCK_MARGIN_MS } from 'oauth2/src/storage.ts';
import { AUDIENCE_ACCOUNT_MISMATCH } from 'oauth2/src/audienceAccount.ts';
import { ADDRESS_ALIAS_UNAVAILABLE, addressAliasesOfAccount } from '../../methods/helpers/addressAliases.ts';
import { isAddressAliasShape } from 'business/src/users/aliasShape.ts';
import { canonicalStreamId, parseStoreIdAndStoreItemId } from 'mall/src/helpers/storeDataUtils.ts';
import { getMall } from 'mall';
import { quotaAdded, quotaRefusal, readAccountLimits } from '../../methods/helpers/accountQuotas.ts';
// The CMC relationship rule a consent follows: one live grant per (role,
// counterparty, scope stream); a newer accept ends the older ones.
import { relationshipGrantsOf } from 'cmc/src/replacedGrants.ts';
import { scopeOfAccess } from 'cmc/src/relationshipKey.ts';
import type { CmcAccessLike } from 'cmc/src/_types.ts';

/** Trigger-scope parent for OAuth-driven CMC accepts on the user's account. */
const OAUTH_CMC_PARENT = ':_cmc:apps:oauth';

/** (client, scope stream) pairs already warned about (see warnSharedOfferScope), bounded. */
const sharedScopeWarned = new Set<string>();
const MAX_SHARED_SCOPE_WARNED = 1000;

/** The consent's address alias is not the account's to give (any more): /accept refuses it like another account's address. */
function audienceMismatch (): Error {
  const e = new Error('oauth2.createAccess: the address alias is not an unheld address alias of the account') as Error & { code: string };
  e.code = AUDIENCE_ACCOUNT_MISMATCH;
  return e;
}

function isAliasUnavailable (err: unknown): boolean {
  const e = err as { code?: unknown; data?: { reason?: unknown } | null } | null;
  return e?.code === AUDIENCE_ACCOUNT_MISMATCH || e?.data?.reason === ADDRESS_ALIAS_UNAVAILABLE;
}

/** The session-side helpers the grants need (see sessions.ts). */
type SessionHelpers = {
  mintAccessDirect: (params: {
    userId: string;
    username: string;
    clientId: string;
    permissions: Array<Record<string, unknown>>;
    expiresAt: number;
    dataGrantAccessId?: string;
    chainPermissions?: Array<Record<string, unknown>>;
    lineage?: 'registry' | 'cmc' | 'access';
    alias?: string | null;
    audience?: string;
    launch?: { context: unknown; reach?: { id: string } };
  }) => Promise<{ accessId: string; accessToken: string; apiEndpoint: string }>;
  setGrantOf: (userId: string, username: string, grantId: string, clientId: string) => Promise<void>;
  setGrantState: (userId: string, username: string, grantId: string, name: string, value: unknown) => Promise<void>;
  setGrantClient: (userId: string, username: string, grantId: string, clientId: string) => Promise<void>;
  storedSessionPermissions: (permissions: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
};

/** The owner's access a consent runs under, for the audit record. */
function askedBy (context: Ctx): { by?: string } {
  const id = (context.access as { id?: unknown } | null | undefined)?.id;
  return typeof id === 'string' ? { by: id } : {};
}

export function createGrants (env: GlueEnv, sessions: SessionHelpers) {
  const { apiRead, apiWrite } = env;

  // Idempotent streams.create: swallows "already exists" only.
  async function ensureStream (context: Ctx, id: string, parentId: string, name: string): Promise<void> {
    try {
      await apiWrite(context, 'streams.create', { id, parentId, name }, { expectedErrorIds: ['item-already-exists'] });
    } catch (err: unknown) {
      const e = err as { id?: string; data?: { id?: string } } | null;
      const errId = e?.id ?? e?.data?.id;
      if (errId === 'item-already-exists') return;
      throw err;
    }
  }

  // A consent that cannot complete because the account is at a quota is
  // refused before its first write: nothing granted, nothing withdrawn.
  async function requireRoom (context: Ctx, demand: { events?: number; accesses?: number }): Promise<void> {
    const refusal = await quotaRefusal(context.user.id, readAccountLimits((key) => env.config.get(key)), demand, { fresh: true });
    if (refusal != null) throw refusal;
  }

  // The durable consent record for a granular OAuth grant is the CMC
  // data-grant on the user's account, keyed by the offer event id.
  function dataGrantOfOffer (accesses: DataGrant[], offerEventId: string): DataGrant | null {
    for (const a of accesses) {
      const cmcCd = a?.clientData?.cmc;
      if (cmcCd?.role === 'counterparty' && cmcCd?.offerEventId === offerEventId) return a;
    }
    return null;
  }

  // The durable CMC data-grant of a granular grant: created through a real
  // `consent/accept-cmc` on the first authorization, reused and widened on
  // re-authorization (see createAccess).
  async function ensureCmcGrant (context: Ctx, clientId: string, offer: CmcOffer,
    grantedPermissions: Array<Record<string, unknown>>): Promise<DataGrant> {
    // The account's grants before this consent: the one of this offer, and the
    // ones a first authorization ends (see warnSharedOfferScope).
    const before: DataGrant[] = (await apiRead(context, 'accesses.get', {}))?.accesses ?? [];
    let dataGrant: DataGrant | null = null;
    if (offer.offerEventId != null) {
      dataGrant = dataGrantOfOffer(before, offer.offerEventId);
    }
    if (dataGrant == null) {
      // First authorization: drive the real CMC accept. The plugin's
      // dispatch is fire-and-forget w.r.t. the events.create response,
      // so poll for the data-grant (keyed by the accept event id the
      // plugin stamps on it) while watching the trigger for failure.
      const scopeStreamId = OAUTH_CMC_PARENT + ':' + clientId;
      // (the accept trigger; the data-grant itself is the server's write)
      await requireRoom(context, { events: 1 });
      await ensureStream(context, OAUTH_CMC_PARENT, ':_cmc:apps', 'OAuth2 grants');
      await ensureStream(context, scopeStreamId, OAUTH_CMC_PARENT, clientId);
      const created = await apiWrite(context, 'events.create', {
        streamIds: [scopeStreamId],
        type: 'consent/accept-cmc',
        content: {
          capabilityUrl: offer.capabilityUrl,
          grantedPermissions,
        },
      });
      const acceptEventId = created?.event?.id;
      if (typeof acceptEventId !== 'string') {
        throw new Error('oauth2.createAccess: consent accept trigger was not created');
      }
      // Key on the trigger's TERMINAL status, never on the mere presence of
      // the data-grant. handleAccept creates the grant BEFORE delivering the
      // accept to the peer and rolls it back on a 4xx refusal, so trusting a
      // grant the instant it appears could mint an OAuth access against a
      // consent that is about to be refused (an invalidated / consumed link).
      // The dispatch stamps `status: 'completed'` (+ dataGrantAccessId) on
      // success and `status: 'failed'` (+ failure) on refusal; resolve the
      // grant only once the trigger says completed.
      dataGrant = await awaitConsentOutcome<DataGrant>({
        getTrigger: async () => {
          const trigger = await apiRead(context, 'events.getOne', { id: acceptEventId });
          return (trigger?.event?.content ?? {}) as ConsentTrigger;
        },
        resolveDataGrant: async (trigger) => {
          const all = await apiRead(context, 'accesses.get', {});
          const list: DataGrant[] = all?.accesses ?? [];
          // Prefer the id the dispatch stamped; fall back to the acceptEventId
          // match for robustness if the stamp is somehow absent.
          if (typeof trigger.dataGrantAccessId === 'string') {
            const byId = list.find((a) => accessBaseId(a?.id) === trigger.dataGrantAccessId);
            if (byId != null) return byId;
          }
          return list.find((a) =>
            a?.clientData?.cmc?.role === 'counterparty' &&
            a?.clientData?.cmc?.acceptEventId === acceptEventId) ?? null;
        },
        // Success now waits for the FULL accept delivery round-trip (the
        // trigger reaches `completed` only after the peer answers), so the
        // deadline MUST exceed the outbound per-attempt delivery timeout
        // (cmc outbound DEFAULT_TIMEOUT_MS = 15s) with margin. A shorter
        // budget would turn a slow-but-successful peer (10-15s: cold
        // container, cross-region) into a 500 for a consent that then
        // completes in the background.
        deadlineMs: 25_000,
        sleepMs: 100,
        describe: 'acceptEventId=' + acceptEventId,
      });
      warnSharedOfferScope(clientId, offer, dataGrant, before);
    } else {
      // Re-authorization: join this consent into the data-grant, stream by
      // stream (never narrows: the user manages narrowing via consent
      // scope-update / access update). A stream granted at another level
      // gets the level covering both; when no level covers exactly both
      // (`read` and `create-only`), the consent is refused rather than
      // granting a capability nobody consented to.
      const currentPermissions = dataGrant.permissions ?? [];
      const merged = mergeStreamPermissions(currentPermissions, grantedPermissions, 'join');
      if (merged.conflicts.length > 0) throw new PermissionMergeConflictError(merged.conflicts);
      if (!samePermissionKeys(currentPermissions, merged.permissions)) {
        const updated = await apiWrite(context, 'accesses.update', {
          id: dataGrant.id,
          update: { permissions: merged.permissions },
        });
        if (updated?.access != null) dataGrant = updated.access;
      }
    }
    return dataGrant!;
  }

  // A consent is one CMC relationship per (app account, scope stream of the
  // offer): a first authorization of an offer published on the scope stream
  // of another grant the account holds toward the same app ends that grant and
  // its sessions (cmc replacedGrants, asynchronously, once the app's
  // back-channel reaches the new grant). With several `cmcOffers` on one scope
  // stream, each authorization ends the previous one's: a registration fault
  // the core cannot see at registration (an offer's scope is known only once
  // resolved), told to the operator here, once per client and scope.
  function warnSharedOfferScope (clientId: string, offer: CmcOffer, grant: DataGrant, before: DataGrant[]): void {
    const keeper = grant as unknown as CmcAccessLike;
    const cmcCd = keeper.clientData?.cmc;
    const scope = scopeOfAccess(keeper);
    if (cmcCd == null || typeof cmcCd.role !== 'string' || scope == null) return;
    const replaced = relationshipGrantsOf({
      accesses: before as unknown as CmcAccessLike[],
      role: cmcCd.role,
      counterparty: cmcCd.counterparty,
      scopeStreamId: scope,
      excludeId: keeper.id,
    }).filter((a) => a.clientData?.cmc?.offerEventId !== offer.offerEventId);
    if (replaced.length === 0) return;
    const key = clientId + '\n' + scope;
    if (sharedScopeWarned.has(key)) return;
    if (sharedScopeWarned.size >= MAX_SHARED_SCOPE_WARNED) sharedScopeWarned.clear();
    sharedScopeWarned.add(key);
    env.logger.warn('oauth2: client "' + clientId + '": the consent to offer "cmc:' + offer.offerName +
      '" ends ' + replaced.length + ' earlier grant(s) the account held toward the same app on the same scope stream ' +
      scope + ', with their sessions. Publish each cmc offer on its own scope stream.');
  }

  // A registry client (no app account, no CMC): the durable consent record
  // is a data-grant named after the client, found again by that identity on
  // re-authorization, with no expiry: it lives until the user withdraws it.
  // The app sees the user's stable internal id as the subject, or, for a
  // pseudonymous grant (`randomAlias`), the grant's alias, which every
  // session of the grant carries too.
  // /accept decides the grant's permissions after the consent (`next`: the
  // composed consent when the screen showed it, else the consent joined into
  // the current grant, never narrowing; see the oauth2 component); a call
  // without them is refused before anything is written. A
  // re-authorization that switches between the two subject modes (the user
  // acknowledged it at /accept) withdraws the old grant first (its sessions
  // die, its alias is released, its refresh chains end), then a new grant is
  // made.
  // A consent bound to one of the account's address aliases (`adopt`) makes
  // the grant carry that alias: a current grant carrying another one, or
  // none, is a change of subject like the above. So is a consent bound to
  // the username's address (`atUsername`) over a grant that adopted an
  // address alias: its tokens are used at the alias only.
  async function registryGrantFor (context: Ctx, clientId: string, wantAlias: boolean,
    next: Array<Record<string, unknown>> | undefined, subjectChange: unknown, adopt: string | null = null,
    atUsername: boolean = false): Promise<DataGrant> {
    // /accept always hands the final set (the default forbids included): a
    // grant is never written without it.
    if (next == null) throw new Error('oauth2.createAccess: a registry consent needs the grant\'s final permissions');
    await requireRoomForRegistryGrant(context, clientId, (grant) => replaces(grant));
    let current = await findRegistryGrant(context, clientId);
    if (current != null && replaces(current)) {
      // Defence in depth: only a change of subject mode /accept checked (and
      // the user acknowledged) may replace the grant; a concurrent consent
      // that changed the grant in between is refused.
      if (subjectChange == null) throw new Error('oauth2.createAccess: the grant\'s subject mode changed during the consent');
      await deleteAccessChainRecorded({ id: context.user.id, username: context.user.username }, { id: parseAccessRef(current.id).base },
        { source: 'oauth2', cause: 'consent-subject-changed', ...askedBy(context) });
      quotaAdded(context.user.id, { accesses: -1 });
      current = null;
    }
    /** Whether the consent needs another grant than this one (another subject). */
    function replaces (grant: DataGrant): boolean {
      const alias = typeof grant.alias === 'string' && grant.alias.length > 0 ? grant.alias : null;
      return adopt != null
        ? alias !== adopt
        : (alias != null) !== wantAlias || (atUsername && alias != null && isAddressAliasShape(alias));
    }
    // A changed grant re-cuts its live sessions: accesses.update does it
    // (reconcileSessionsOfGrant), for this write as for the owner's own.
    return await ensureRegistryGrant(context, clientId, current, next, wantAlias, adopt);
  }

  // The user's current grant for a registry client, read only (no repair
  // write): what the consent screen composes with the request. `streamIds`:
  // the streams the request names; for each existing one the grant does not
  // hold by id, `heldAt` gives the level the grant reaches it at through the
  // stream tree.
  async function readRegistryGrant ({ session, clientId, streamIds }: {
    session: { _context?: unknown; [key: string]: unknown }; clientId: string; streamIds?: string[];
  }): Promise<{
    permissions: Array<Record<string, unknown>>;
    aliased: boolean;
    alias: string | null;
    heldAt?: Record<string, string | null | undefined>;
  } | null> {
    const context = session._context as Ctx | undefined;
    if (context == null) throw new Error('oauth2.readRegistryGrant: session missing _context');
    const grant = await findRegistryGrant(context, clientId, { repair: false });
    if (grant == null) return null;
    const aliased = typeof grant.alias === 'string' && grant.alias.length > 0;
    const permissions = grant.permissions ?? [];
    const heldById = new Set<string>(permissions
      .filter((p) => typeof p.streamId === 'string')
      .map((p) => canonicalStreamId(p.streamId as string)));
    const toResolve = [...new Set((streamIds ?? []).map((id) => canonicalStreamId(id)))]
      .filter((id) => !heldById.has(id));
    let heldAt: Record<string, string | null | undefined> | undefined;
    if (toResolve.length > 0) {
      const grantStreams = permissions.filter((p) => typeof p.streamId === 'string') as unknown as Permission[];
      const levelAt = await accessLogicResolver(context.user.id, grantStreams);
      const mall = await getMall();
      heldAt = {};
      for (const id of toResolve) {
        // A stream that does not exist yet is not lifted: an entry at the
        // `*` level would follow it wherever it is created later.
        const [storeId, storeStreamId] = parseStoreIdAndStoreItemId(id);
        const stream = await mall.streams.getOneWithNoChildren(context.user.id, storeStreamId, storeId);
        if (stream == null) continue;
        heldAt[id] = await levelAt(id);
      }
    }
    return {
      permissions,
      aliased,
      alias: aliased ? grant.alias as string : null,
      ...(heldAt != null ? { heldAt } : {}),
    };
  }

  // Create the registry grant with `permissions`, or bring the current one to
  // exactly `permissions` (written only when the entry set differs). The
  // caller decides the final set.
  async function ensureRegistryGrant (context: Ctx, clientId: string, current: DataGrant | null,
    permissions: Array<Record<string, unknown>>, wantAlias: boolean, adopt: string | null = null): Promise<DataGrant> {
    let grant = current;
    if (grant == null) {
      // A new grant made after a change of subject mode carries the former
      // grant's restrictions, read back from storage: a feature name stored
      // before the set was closed is dropped (inert, and accesses.create
      // refuses it).
      permissions = withoutUnknownFeatures(permissions);
      try {
        // The address alias is handed to accesses.create on this context only
        // (never a request parameter: the API refuses a client-set alias).
        const adopting = context as Ctx & { addressAliasToAdopt?: string };
        let created;
        try {
          if (adopt != null) adopting.addressAliasToAdopt = adopt;
          created = await apiWrite(context, 'accesses.create', {
            type: 'app',
            name: REGISTRY_GRANT_PREFIX + clientId,
            deviceName: REGISTRY_GRANT_DEVICE,
            permissions,
            ...(wantAlias && adopt == null ? { randomAlias: true } : {}),
          });
        } finally {
          delete adopting.addressAliasToAdopt;
        }
        if (created?.access == null || typeof created.access.id !== 'string') {
          throw new Error('oauth2.createAccess: accesses.create returned no data-grant');
        }
        if (adopt != null) await keepSoleHolder(context, created.access, adopt);
        // `clientData.oauth` is server-owned: written storage-direct.
        await sessions.setGrantOf(context.user.id, context.user.username, created.access.id, clientId);
        return created.access;
      } catch (err: unknown) {
        if (adopt != null && isAliasUnavailable(err)) throw audienceMismatch();
        // A concurrent first consent may have won the (type, name, deviceName) slot.
        grant = await findRegistryGrant(context, clientId);
        if (grant == null) throw err;
        // That consent's grant must carry the address this one is bound to.
        if (adopt != null && grant.alias !== adopt) throw audienceMismatch();
      }
    }
    if (!samePermissionKeys(grant.permissions ?? [], permissions)) {
      const updated = await apiWrite(context, 'accesses.update', {
        id: grant.id,
        update: { permissions },
      });
      if (updated?.access != null) grant = updated.access;
    }
    return grant;
  }

  // One grant per address alias. Two consents of different clients bound to
  // the same unheld alias at the same moment could both adopt it: the one
  // created first (then the lower id) keeps it, the other withdraws its own
  // new grant (the alias stays held by the first) and is refused.
  // The owner deleting the alias while the grant was being written (the
  // deletion releases the name first, then withdraws its holders): a grant
  // written after the release carries a name in no index, so it withdraws
  // itself and the consent is refused; one written before is withdrawn by
  // the deletion.
  async function keepSoleHolder (context: Ctx, ours: DataGrant, alias: string): Promise<void> {
    const all = await apiRead(context, 'accesses.get', { includeExpired: true });
    const order = (a: DataGrant) => [typeof a.created === 'number' ? a.created : 0, String(a.id)] as const;
    const before = (a: DataGrant, b: DataGrant) => {
      const [ca, ia] = order(a);
      const [cb, ib] = order(b);
      return ca !== cb ? ca < cb : ia < ib;
    };
    const rivals = (all?.accesses ?? []).filter((a) => a?.alias === alias && a.id !== ours.id);
    const stillOwned = (await addressAliasesOfAccount(context.user.id)).includes(alias);
    if (stillOwned && !rivals.some((a) => before(a, ours))) return;
    await deleteAccessChainRecorded({ id: context.user.id, username: context.user.username }, { id: parseAccessRef(ours.id).base },
      { source: 'oauth2', cause: 'alias-race-lost', ...askedBy(context) });
    throw audienceMismatch();
  }

  // The grant's identity is (type, name, deviceName), unique among live
  // accesses; `clientData.oauth.grantOf` confirms it and is written again
  // when missing (a grant whose stamp did not land, after a failure between
  // the create and the stamp). Consequence: an app access the owner creates by
  // hand with that name and deviceName is adopted as the grant (only the
  // owner can create one: app tokens create shared accesses only).
  // An expired grant (the owner may put an expiry on it) still holds the
  // (type, name, deviceName) slot: on a consent (`repair`) it is withdrawn
  // (its sessions and chains go with it) so a fresh one can be made; a
  // read-only lookup treats it as absent.
  // A grant made before the operator revoked the client id (a client revoked,
  // then registered again under the same id) belongs to the revoked
  // registration: its sessions are refused already (the revoke epoch), and it
  // is treated like an expired one, so the new registration never inherits
  // its permissions nor its minted alias.
  // An address alias such a grant adopted is not released by that repair: it
  // goes back to the owner, unheld (this lazy repair is not the owner's
  // withdrawal), so the consent that triggered it, at that address, adopts it
  // again rather than finding the name gone.
  async function findRegistryGrant (context: Ctx, clientId: string, opts: { repair?: boolean } = {}): Promise<DataGrant | null> {
    const result = await apiRead(context, 'accesses.get', { includeExpired: true });
    let grant = (result?.accesses ?? []).find((a) =>
      a?.type === 'app' && a?.name === REGISTRY_GRANT_PREFIX + clientId &&
      a?.deviceName === REGISTRY_GRANT_DEVICE) ?? null;
    if (grant != null && (
      (typeof grant.expires === 'number' && grant.expires <= Date.now() / 1000) ||
      await madeBeforeClientRevoke(grant, clientId))) {
      if (opts.repair !== false) {
        await deleteAccessChainRecorded({ id: context.user.id, username: context.user.username },
          { id: parseAccessRef(grant.id).base, keepAddressAliases: true },
          { source: 'oauth2', cause: 'grant-expired-or-client-revoked', ...askedBy(context) });
        quotaAdded(context.user.id, { accesses: -1 });
      }
      grant = null;
    }
    if (grant != null && opts.repair !== false && grant.clientData?.oauth?.grantOf !== clientId) {
      await sessions.setGrantOf(context.user.id, context.user.username, grant.id, clientId);
    }
    return grant;
  }

  /**
   * Room for the registry grant a consent is about to create: none needed when
   * it reuses the current one, none more when it takes the place of one. A
   * call of the account taking the last place between this and the create (one
   * request wide, on a figure just counted) still withdraws the replaced grant.
   */
  async function requireRoomForRegistryGrant (context: Ctx, clientId: string, replaces: (grant: DataGrant) => boolean): Promise<void> {
    if (readAccountLimits((key) => env.config.get(key)).maxAccesses <= 0) return;
    const usable = await findRegistryGrant(context, clientId, { repair: false });
    if (usable != null && !replaces(usable)) return;
    const all = await apiRead(context, 'accesses.get', { includeExpired: true });
    const takesPlace = (all?.accesses ?? []).some((a) =>
      a?.type === 'app' && a?.name === REGISTRY_GRANT_PREFIX + clientId && a?.deviceName === REGISTRY_GRANT_DEVICE);
    await requireRoom(context, { accesses: takesPlace ? 0 : 1 });
  }

  // The revoke epoch (ms) is read from the platform store at every consent
  // (not the per-core cache the resource checks use: a consent is rare, and
  // must see a revoke made a moment ago on another core).
  async function madeBeforeClientRevoke (grant: DataGrant, clientId: string): Promise<boolean> {
    const platform = storages.platformDB as Parameters<typeof getRevokedAt>[0] | null | undefined;
    if (platform == null) return false;
    // `created` is in seconds; a grant without it is treated as old.
    const createdMs = typeof grant.created === 'number' ? grant.created * 1000 : 0;
    // A client bound to one account: a grant given before its current
    // registration (`registeredAt`) belongs to an earlier one, whatever the
    // tombstone (its client_credentials never use it, so a new consent makes
    // a new grant rather than joining that one).
    const row = await getClient(platform, clientId);
    if (row?.accountBinding === true && typeof row.registeredAt === 'number' && createdMs + REVOKE_CLOCK_MARGIN_MS < row.registeredAt) return true;
    const revokedAt = await getRevokedAt(platform, clientId);
    if (revokedAt == null) return false;
    // At or before the epoch, within its clock margin (one comparison with the grants).
    return issuedBeforeClientRevoke(createdMs, revokedAt);
  }

  // ---------------------------------------------------------------------
  // createAccess: ensures the durable consent record (CMC data-grant or
  // registry grant) then mints the short-TTL OAuth session access under
  // the resolved user. The session holds this consent's granted subset as the
  // grant now bounds it (see below), never more; the data-grant is the
  // consent ceiling that revocation and scope-update govern.
  // ---------------------------------------------------------------------
  async function createAccess ({ session, clientId, expiresAt, offer, grantedPermissions, grantPermissions, subjectChange, grantState, audience, launch }: {
    session: { userId: string; username: string; _context?: Ctx };
    clientId: string;
    scope: string[];
    expiresAt: number;
    offer?: CmcOffer | { kind: 'synthesised'; permissions: Array<Record<string, unknown>>; requestedPermissions?: Array<Record<string, unknown>> };
    grantedPermissions?: Array<Record<string, unknown>>;
    grantPermissions?: Array<Record<string, unknown>>;
    subjectChange?: unknown;
    grantState?: { name: string | null; value: unknown };
    /** The resource server the authorization names, recorded on the session. */
    audience?: string;
    /** A registry client's verified launch context, recorded on the session. */
    launch?: { context: unknown; reach?: { id: string } };
  }): Promise<{
    accessId: string;
    accessToken: string;
    apiEndpoint: string;
    dataGrantAccessId?: string;
    permissions?: Array<Record<string, unknown>>;
    sessionPermissions?: Array<Record<string, unknown>>;
    aliased?: boolean;
  }> {
    const context = session._context;
    if (context == null) {
      throw new Error('oauth2.createAccess: session missing _context (resolveUser did not run?)');
    }

    if (offer == null || !Array.isArray(grantedPermissions) || grantedPermissions.length === 0) {
      throw new Error('oauth2.createAccess: a granular consent grant (offer + grantedPermissions) is required');
    }

    // Effective-permission guard (hierarchical-masking class). /accept
    // already ran the pure entry-subset check; here, with the user's
    // stream tree available, verify the granted subset does not WIDEN the
    // offer at any stream (a dropped restrictive descendant re-inheriting a
    // broader ancestor). Reject as a consent error the endpoint maps to 400.
    const eff = await assertGrantedWithinOffer({
      userId: context.user.id,
      granted: grantedPermissions as unknown as Permission[],
      offered: offer.permissions as unknown as Permission[],
    });
    if (!eff.ok) {
      const e = new Error(
        'granted permissions widen the offer under the stream hierarchy: ' +
        JSON.stringify(eff.violations)) as Error & { code: string };
      e.code = 'consent-widens-offer';
      throw e;
    }

    const registry = (offer as { kind?: string }).kind === 'synthesised';
    // The chain of the session: the granted subset, or, for a registry consent
    // made on the composed screen, the part of it this request names (the
    // grant keeps the rest of what was ticked). A consent leaving the request
    // no reach is refused here, before anything is written.
    let permissions: Array<Record<string, unknown>> = grantedPermissions;
    const requested = registry ? (offer as { requestedPermissions?: unknown }).requestedPermissions : undefined;
    if (Array.isArray(requested)) {
      const requestedLevelAt = await accessLogicResolver(context.user.id, requested as Permission[]);
      permissions = await sessionChainOf(grantedPermissions, requestedLevelAt);
      if (!permissions.some((p) => typeof p.streamId === 'string')) {
        const e = new Error('oauth2.createAccess: the consent leaves the request no reach') as Error & { code: string };
        e.code = REQUEST_NO_REACH;
        throw e;
      }
    }
    const adoptAlias = (offer as { adoptAlias?: unknown }).adoptAlias;
    const dataGrant = registry
      ? await registryGrantFor(context, clientId, (offer as { randomAlias?: boolean }).randomAlias === true, grantPermissions, subjectChange,
        typeof adoptAlias === 'string' ? adoptAlias : null, (offer as { atUsername?: unknown }).atUsername === true)
      : await ensureCmcGrant(context, clientId, offer as CmcOffer, grantedPermissions);
    // A registry grant's state, replaced at every consent (computed by the
    // extension once the grant's permissions were final), written before the
    // session is minted. Server-owned: storage-direct, on the grant only.
    // Window: if this write fails after the grant's permissions were written
    // above, the grant keeps its previous state with the new permissions and
    // the consent answers 500 with no session; the user's next consent
    // computes and writes the state again (the hooks treat it as advisory).
    if (registry && grantState != null && typeof grantState.name === 'string') {
      await sessions.setGrantState(context.user.id, context.user.username, dataGrant.id, grantState.name, grantState.value);
    }
    // A registry grant names its client (a metadata-document client's display
    // fields from its document, or the name the operator registered, as they
    // stand at this consent); server-owned, storage-direct.
    if (registry) await sessions.setGrantClient(context.user.id, context.user.username, dataGrant.id, clientId);

    // The minted row additionally carries the session selfRevoke override
    // (see withSessionSelfRevoke); the CHAIN keeps `permissions` verbatim
    // (returned below), so the refresh-time intersection with the data-grant
    // stays exact.
    // A session starts as its refreshes will continue: the granted subset
    // under the grant as it now stands (its forbidden features, a registry
    // client's default ones included, and the owner's narrower entries in the
    // stream tree), never the granted subset alone.
    const underGrant = await effectiveSessionPermissions(context.user.id, dataGrant as unknown as Record<string, unknown>, permissions);
    // Unreachable in practice (a consent names a stream its grant now holds):
    // never mint a session that reaches nothing.
    if (!underGrant.hasReach) throw new Error('oauth2.createAccess: the grant leaves this consent no reach');
    const sessionPermissions: Array<Record<string, unknown>> = underGrant.permissions;

    // Minted storage-direct, like the refreshed sessions: the session
    // carries the server-owned `clientData.oauth` link to its grant (the API
    // refuses that key), no stream is created from its permissions, and it
    // is recorded as created by the system. The consent itself was recorded
    // above, through the API, on the grant.
    const minted = await sessions.mintAccessDirect({
      userId: context.user.id,
      username: context.user.username,
      clientId,
      permissions: withSessionSelfRevoke(sessionPermissions),
      chainPermissions: permissions,
      // A registry client's consent, or an app-account client's cmc consent.
      lineage: registry ? 'registry' : 'cmc',
      expiresAt,
      dataGrantAccessId: dataGrant.id,
      // An aliased (pseudonymous) grant: the session carries the same alias.
      alias: dataGrant.alias,
      ...(audience != null ? { audience } : {}),
      // A registry client only (the CMC path has no launch).
      ...(registry && launch != null ? { launch } : {}),
    });
    return {
      ...minted,
      dataGrantAccessId: dataGrant.id,
      permissions,
      sessionPermissions: sessions.storedSessionPermissions(sessionPermissions),
      aliased: typeof dataGrant.alias === 'string' && dataGrant.alias.length > 0,
    };
  }

  return { createAccess, readRegistryGrant };
}
