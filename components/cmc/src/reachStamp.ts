/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: the accepting core's stamp of a reach child.
 *
 * On a relationship with reach, the requesting core creates a short-lived
 * read-only access on this account through the consent grant it holds, with
 * `clientData.cmc = { role: 'reach-child', actor: { name, clientId? } }`
 * (the application of the requesting account it is for). This core admits
 * that payload only from an authenticated `app` consent grant whose own copy
 * carries `reach: true`, with its own `cmc:reach:enabled`, for a `shared`
 * access holding `read` entries on named data streams only, no feature entry,
 * and an expiry within its own `cmc:reach:maxTtl`. The stored stamp is
 * rebuilt field by field: the requesting account (`group`) comes from the
 * grant, never from the payload. The three features that hand authority on
 * (`accessCreation`, `webhooks`, `secretSharing`) are appended `forbidden`.
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const C: typeof import('./constants.ts') = require('./constants.ts');
const { hasReach }: typeof import('./features.ts') = require('./features.ts');

type ReachActor = { name: string; clientId?: string };

type ReachChildStamp = {
  role: string;
  actor: ReachActor;
  group: { username: string; host: string };
  viaAccessId: string;
  scopeStreamId: string | null;
  appCode: string | null;
};

type StampAccessLike = {
  id?: unknown;
  type?: unknown;
  clientData?: { cmc?: { role?: unknown; counterparty?: { username?: unknown; host?: unknown } | null; features?: unknown; scopeStreamId?: unknown; appCode?: unknown } | null } | null;
} | null | undefined;

type CreateParamsLike = {
  type?: unknown;
  permissions?: unknown;
  expireAfter?: unknown;
  expires?: unknown;
};

type ReachStampVerdict =
  | { ok: true; stamp: ReachChildStamp; permissions: Array<Record<string, unknown>> }
  | { ok: false; kind: 'not-admitted' }
  | { ok: false; kind: 'refused'; reason: 'disabled' | 'reach-off' }
  | { ok: false; kind: 'invalid'; message: string };

const STAMP_FIELD_MAX = 200;
// The member stamp's character rule (no whitespace, no control, bidirectional
// or zero-width character), with single inner spaces allowed in a display
// name: an application's registered name holds spaces.
// eslint-disable-next-line no-control-regex -- rejecting C0/C1 control characters is the point
const STAMP_STRING = /^[^\s\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+$/;

function isStampString (v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= STAMP_FIELD_MAX && STAMP_STRING.test(v);
}

/** A display name: words of the stamp's character rule, joined by single spaces. */
function isActorName (v: unknown): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= STAMP_FIELD_MAX && v.split(' ').every((w) => STAMP_STRING.test(w));
}

function isPlainObject (value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether the caller is a consent grant (an `app` access of the counterparty role). */
function isConsentGrant (access: StampAccessLike): boolean {
  return access != null && access.type === 'app' && access.clientData?.cmc?.role === C.ROLE_COUNTERPARTY &&
    typeof access.id === 'string' && access.id.length > 0;
}

/** Whether the caller is a consent grant whose own copy of the relationship carries reach. */
function isReachGrant (access: StampAccessLike): boolean {
  return isConsentGrant(access) && hasReach(access?.clientData?.cmc?.features);
}

/** A named data stream: not `*`, not a store root, not a CMC or other reserved stream. */
function isNamedDataStream (streamId: unknown): boolean {
  if (typeof streamId !== 'string' || streamId.length === 0 || streamId === '*') return false;
  if (C.isCmcStreamId(streamId)) return false;
  // `:<store>:` alone (a store root) or any reserved `:_<ns>:` stream.
  if (streamId.startsWith(':') && (streamId.endsWith(':') || streamId.startsWith(':_') || streamId.startsWith(':local::_'))) return false;
  return true;
}

/** The access expiry asked, in seconds from now, or null when none is set. */
function askedTtl (params: CreateParamsLike, nowSeconds: number): number | null {
  if (typeof params.expireAfter === 'number' && Number.isFinite(params.expireAfter)) return params.expireAfter;
  if (typeof params.expires === 'number' && Number.isFinite(params.expires)) return params.expires - nowSeconds;
  return null;
}

/**
 * The verdict on a create with a reach stamp. Order: the caller (a consent
 * grant, else the existing refusal), this core's switch, the grant's own
 * reach, the payload, the access asked.
 */
function reachChildStamp (access: StampAccessLike, payload: unknown, params: CreateParamsLike,
  opts: { enabled: boolean; maxTtl: number; nowSeconds?: number }): ReachStampVerdict {
  if (!isConsentGrant(access)) return { ok: false, kind: 'not-admitted' };
  if (opts.enabled !== true) return { ok: false, kind: 'refused', reason: 'disabled' };
  if (!isReachGrant(access)) return { ok: false, kind: 'refused', reason: 'reach-off' };
  const group = access!.clientData!.cmc!.counterparty;
  if (!isStampString(group?.username) || !isStampString(group?.host)) return { ok: false, kind: 'not-admitted' };

  if (!isPlainObject(payload)) return { ok: false, kind: 'invalid', message: 'the stamp must be an object' };
  if (Object.keys(payload).length !== 2 || payload.role !== C.ROLE_REACH_CHILD || !isPlainObject(payload.actor)) {
    return { ok: false, kind: 'invalid', message: 'the stamp must be exactly { role: "reach-child", actor: { name, clientId? } }' };
  }
  const actor = payload.actor;
  const actorKeys = Object.keys(actor);
  if (!actorKeys.includes('name') || actorKeys.some((k) => k !== 'name' && k !== 'clientId') || !isActorName(actor.name) ||
      (actor.clientId !== undefined && !isStampString(actor.clientId))) {
    return { ok: false, kind: 'invalid', message: 'actor must be { name, clientId? } of printable strings of at most 200 characters' };
  }

  if (params.type !== 'shared') return { ok: false, kind: 'invalid', message: 'a reach child is a shared access' };
  const permissions = params.permissions;
  if (!Array.isArray(permissions) || permissions.length === 0) return { ok: false, kind: 'invalid', message: 'a reach child holds at least one stream permission' };
  for (const p of permissions) {
    if (!isPlainObject(p) || typeof p.feature === 'string' || p.level !== 'read' || !isNamedDataStream(p.streamId)) {
      return { ok: false, kind: 'invalid', message: 'a reach child holds read entries on named data streams only, and no feature entry' };
    }
  }
  const now = opts.nowSeconds ?? Date.now() / 1000;
  const ttl = askedTtl(params, now);
  if (ttl == null || ttl <= 0 || ttl > opts.maxTtl) {
    return { ok: false, kind: 'invalid', message: 'a reach child expires within ' + opts.maxTtl + ' seconds' };
  }

  const grantCmc = access!.clientData!.cmc!;
  const stamp: ReachChildStamp = {
    role: C.ROLE_REACH_CHILD,
    actor: { name: actor.name as string, ...(actor.clientId !== undefined ? { clientId: actor.clientId as string } : {}) },
    group: { username: group!.username as string, host: group!.host as string },
    viaAccessId: access!.id as string,
    scopeStreamId: typeof grantCmc.scopeStreamId === 'string' ? grantCmc.scopeStreamId : null,
    appCode: typeof grantCmc.appCode === 'string' ? grantCmc.appCode : null,
  };
  const withForbids = [
    ...(permissions as Array<Record<string, unknown>>),
    { feature: 'accessCreation', setting: 'forbidden' },
    { feature: 'webhooks', setting: 'forbidden' },
    { feature: 'secretSharing', setting: 'forbidden' },
  ];
  return { ok: true, stamp, permissions: withForbids };
}

export { reachChildStamp, isReachGrant, isConsentGrant, isActorName, isStampString };
export type { ReachChildStamp, ReachStampVerdict, ReachActor };
