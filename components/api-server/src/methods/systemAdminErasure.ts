/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { MethodNext as Next, ResultBag } from './_types.ts';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import { auditAs, inActorTrail, setAuditDetails, wrap } from './helpers/adminAudit.ts';
import type { AdminAuditContext } from './helpers/adminAudit.ts';
import { readAdminConfig } from 'business/src/admin/config.ts';
import { isStepUpFresh } from 'business/src/admin/sessions.ts';
import { runDeletionGuards } from 'business/src/auth/deletionTeardown.ts';
import { Deletion } from 'business/src/auth/deletion.ts';
import { getErasuresLocal, STALE_ERASURE_MS } from 'business/src/auth/erasures.ts';
import { readRoleRow, activeGrants } from 'business/src/admin/roles.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import * as storages from 'storages';
import { getStorageLayer } from 'storage';
import { factory as errors } from 'errors';
import { ready, getLogger } from '@pryv/boiler';
import { platform } from 'platform';
import { homeCoreError } from './helpers/homeCoreAnswer.ts';

/**
 * Account erasure by an administrator (route in
 * routes/system-admin-erasure.ts, method id declared in
 * audit/src/apiMethods/adminErasure.ts):
 *
 *   system.users.erase   { username, userId?, dryRun? }   erase the account for good
 *
 * The same erasure as `DELETE /users/:username` (business/src/auth/deletion.ts):
 * the relationship teardown steps of the plugins, the erasure record (resumed
 * when it stops midway), every step in the maintenance scope, the erasure
 * ledger. What differs from that route:
 * - the subject is an administrator session holding `users:erase` (owner) or
 *   the admin key in full scope (the /system gate checked it, and the lockdown
 *   step the `users` capability); a session needs a recent second factor,
 *   checked here so that a refusal is recorded; any other subject is refused;
 * - it is served by the account's home core only: another core answers 400
 *   `invalid-operation` with `data.homeCoreUrl` (503 `api-unavailable` when
 *   the platform has no usable url for it);
 * - the account of an administrator (an active role grant) is erased only by
 *   a subject that could revoke its roles itself (`roles:grant`: a platform
 *   owner) or the admin key: an owner scoped to a core erases ordinary
 *   accounts only. The roles the erasure revokes are recorded;
 * - the deletion guards run strict and fail closed: an objection, a guard that
 *   fails and a guard that cannot decide (a controlled account's core that does
 *   not answer) refuse the erasure, whoever the subject; there is no override
 *   here, the admin key keeps its own on `DELETE /users/:username`;
 * - `userId`, when given, must be the account the name resolves to (the one a
 *   dry run showed), else 400 `invalid-operation` `data.id: account-changed`;
 * - `dryRun: true` runs every check (an erasure already in progress included)
 *   and erases nothing; it answers the canonical name and the account id;
 * - `user-account.delete` without `adminToken` refuses it, as it refuses the
 *   admin key on `DELETE /users/:username`.
 *
 * Audit: the call is recorded in the platform trail, done or refused by this
 * method, with the account's id and the keyed hash of its name (never the
 * name), and once done in the acting administrator's own trail; the erased
 * account's own trail gets the deletion record where it outlives the account
 * (`audit.onUserDelete: keep`), with the trigger `admin`.
 */

type ErasureContext = AdminAuditContext & {
  user?: { id: string; username: string };
  erasureTrigger?: string;
  /** `dryRun: true`: the erasure steps are skipped. */
  erasureDryRun?: boolean;
  /** The account id the caller expects (`userId`), checked once the name is resolved. */
  erasureExpectedUserId?: string;
  /** The active role grants of the account, revoked by the erasure (role and scope only). */
  erasureRoleGrants?: Array<{ role: string; scope: string }>;
};
type Step = (context: ErasureContext, params: Record<string, unknown>, result: ResultBag, next: Next) => unknown;

const PARAMS = Object.freeze(['username', 'userId', 'dryRun']);
const USERNAME_MAX_LENGTH = 100;
const USER_ID_MAX_LENGTH = 128;
const STEP_UP_MESSAGE = 'This act needs a recent second factor: renew it with POST /system/admin/session/step-up, then repeat the request.';

/**
 * Whether the call lacks a recent second factor: the admin key has none to
 * give and needs none; an administrator session needs one; any other subject
 * (none, a setup session, a peer: never admitted by the route table) is
 * refused, so an in-process caller cannot skip it.
 */
export function stepUpMissing (subject: AdminSubject | undefined, stepUpMs: number, now: number = Date.now()): boolean {
  if (subject?.kind === 'key') return false;
  if (subject?.kind !== 'session' || subject.session == null) return true;
  return !isStepUpFresh(subject.session, now, stepUpMs);
}

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  const config = await ready();
  const logger = getLogger('system-admin-erasure');
  const deletion = new Deletion(null, await getStorageLayer(), config);
  const store = (): AdminStore => storages.platformDB as AdminStore;

  const checkRequest = wrap(async (context: ErasureContext, params) => {
    const extra = Object.keys(params).filter((k) => !PARAMS.includes(k));
    if (extra.length > 0) return errors.invalidParametersFormat('Unknown parameter(s): ' + extra.join(', ') + '.', { parameters: extra });
    const { username, userId, dryRun } = params;
    if (typeof username !== 'string' || username.length === 0 || username.length > USERNAME_MAX_LENGTH) {
      return errors.invalidParametersFormat('`username` must be the name of the account to erase.');
    }
    if (userId != null && (typeof userId !== 'string' || userId.length === 0 || userId.length > USER_ID_MAX_LENGTH)) {
      return errors.invalidParametersFormat('`userId`, when given, must be the id of the account to erase (as a dry run answers it).');
    }
    if (dryRun != null && typeof dryRun !== 'boolean') return errors.invalidParametersFormat('`dryRun` must be true or false.', { dryRun });
    // The record names the account (its id and the keyed hash of its name), also when the act is refused.
    setAuditDetails(context, { target: { username }, diff: { dryRun: dryRun === true } });
    const canDelete = config.get('user-account:delete');
    if (!Array.isArray(canDelete) || !canDelete.includes('adminToken')) {
      return errors.forbidden('Account deletion by an administrator is switched off on this core: `user-account.delete` does not list adminToken.', { setting: 'user-account.delete' });
    }
    if (stepUpMissing(context.adminSubject, readAdminConfig(config).session.stepUpMs)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
    // The account's data lives on its home core: only that core erases it.
    if (!platform.isSingleCore) {
      const home = await platform.getUserCore(username);
      if (home != null && home !== platform.coreId) return homeCoreError(platform, home);
    }
    context.erasureTrigger = 'admin';
    context.erasureDryRun = dryRun === true;
    if (typeof userId === 'string') context.erasureExpectedUserId = userId;
  });

  /**
   * Once the account is resolved: the account the caller expects, an
   * administrator's account (`roles:grant` needed), an erasure already in
   * progress (a dry run; the real run finds it when it opens its record), then
   * the deletion guards of the plugins, strict and failing closed: any
   * objection refuses, whoever the subject.
   */
  const checkAccount = wrap(async (context: ErasureContext) => {
    const account = context.user;
    if (account == null) throw new Error('AF: the account was resolved');
    if (context.erasureExpectedUserId != null && context.erasureExpectedUserId !== account.id) {
      return errors.invalidOperation('The name now resolves to another account than the one given by `userId`: look the account up again.', { id: 'account-changed' });
    }
    const grants = activeGrants(await readRoleRow(store(), account.id), Date.now()).map((g) => ({ role: g.role, scope: g.scope }));
    context.erasureRoleGrants = grants;
    const subject = context.adminSubject;
    if (grants.length > 0 && subject?.kind !== 'key' && subject?.permissions.has('roles:grant') !== true) {
      return errors.invalidOperation('This account holds an administrator role: only an administrator who can revoke roles (a platform owner) erases it; revoke its roles first.', { id: 'administrator-account' });
    }
    if (context.erasureDryRun === true) {
      const pending = await (await getErasuresLocal()).get(account.id);
      if (pending != null && pending.username === account.username && Date.now() - pending.updatedAt < STALE_ERASURE_MS) {
        return errors.invalidOperation('An erasure of this account is already in progress.', { userId: account.id });
      }
    }
    const objections = await runDeletionGuards({ id: account.id, username: account.username }, logger, { failClosed: true, strict: true });
    if (objections.length === 0) return;
    const [first] = objections;
    return errors.invalidOperation(first.message, Object.assign({}, ...objections.map((o) => o.data)));
  });

  /** A step of the erasure, skipped on a dry run. */
  function unlessDryRun (step: Step): Step {
    return (context, params, result, next) => context.erasureDryRun === true ? next() : step(context, params, result, next);
  }

  function answer (context: ErasureContext, _params: Record<string, unknown>, result: ResultBag, next: Next) {
    const dryRun = context.erasureDryRun === true;
    const roleGrants = context.erasureRoleGrants ?? [];
    result.erasure = { userId: context.user?.id, username: context.user?.username, dryRun, roleGrants };
    // The roles the erasure revoked (its teardown removes the role row), in the record: role and scope only.
    if (!dryRun && roleGrants.length > 0) setAuditDetails(context, { result: { rolesRevoked: roleGrants } });
    next();
  }

  systemAPI.register('system.users.erase',
    auditAs('subject'),
    checkRequest,
    deletion.validateUserExists.bind(deletion),
    deletion.validateUserFilepaths.bind(deletion),
    checkAccount,
    ...(deletion.erasureSteps() as Step[]).map(unlessDryRun),
    answer,
    inActorTrail());
}
