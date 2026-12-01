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
import { getStorageLayer } from 'storage';
import { factory as errors } from 'errors';
import { ready, getLogger } from '@pryv/boiler';
import { platform } from 'platform';

/**
 * Account erasure by an administrator (route in
 * routes/system-admin-erasure.ts, method id declared in
 * audit/src/apiMethods/adminErasure.ts):
 *
 *   system.users.erase   { username, dryRun? }   erase the account for good
 *
 * The same erasure as `DELETE /users/:username` (business/src/auth/deletion.ts):
 * the relationship teardown steps of the plugins, the erasure record (resumed
 * when it stops midway), every step in the maintenance scope, the erasure
 * ledger. What differs from that route:
 * - the subject is an administrator session holding `users:erase` (owner) or
 *   the admin key in full scope (the /system gate checked it, and the lockdown
 *   step the `users` capability); a session needs a recent second factor,
 *   checked here so that a refusal is recorded;
 * - it is served by the account's home core only: another core answers 400
 *   `invalid-operation` with `data.homeCoreUrl`;
 * - an objection of a deletion guard (the last owner of the platform, a
 *   controlled account left without a way in, a guard that cannot answer)
 *   refuses the erasure, whoever the subject: the admin key keeps its override
 *   on `DELETE /users/:username`;
 * - `dryRun: true` runs every check and erases nothing;
 * - `user-account.delete` without `adminToken` refuses it, as it refuses the
 *   admin key on `DELETE /users/:username`.
 *
 * Audit: the call is recorded in the platform trail, done or refused, with
 * the account's id and the keyed hash of its name (never the name), and in
 * the acting administrator's own trail; the erased account's own trail gets
 * the deletion record where it outlives the account (`audit.onUserDelete:
 * keep`), with the trigger `admin`.
 */

type ErasureContext = AdminAuditContext & {
  user?: { id: string; username: string };
  erasureTrigger?: string;
  /** `dryRun: true`: the erasure steps are skipped. */
  erasureDryRun?: boolean;
};
type Step = (context: ErasureContext, params: Record<string, unknown>, result: ResultBag, next: Next) => unknown;

const PARAMS = Object.freeze(['username', 'dryRun']);
const USERNAME_MAX_LENGTH = 100;
const STEP_UP_MESSAGE = 'This act needs a recent second factor: renew it with POST /system/admin/session/step-up, then repeat the request.';

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  const config = await ready();
  const logger = getLogger('system-admin-erasure');
  const deletion = new Deletion(null, await getStorageLayer(), config);

  /** An administrator session without a recent second factor (the admin key has none to give). */
  function stepUpMissing (subject: AdminSubject | undefined): boolean {
    if (subject?.kind !== 'session') return false;
    // The gate always sets the session row of a session subject: without it, refuse.
    if (subject.session == null) return true;
    return !isStepUpFresh(subject.session, Date.now(), readAdminConfig(config).session.stepUpMs);
  }

  const checkRequest = wrap(async (context: ErasureContext, params) => {
    const extra = Object.keys(params).filter((k) => !PARAMS.includes(k));
    if (extra.length > 0) return errors.invalidParametersFormat('Unknown parameter(s): ' + extra.join(', ') + '.', { parameters: extra });
    const { username, dryRun } = params;
    if (typeof username !== 'string' || username.length === 0 || username.length > USERNAME_MAX_LENGTH) {
      return errors.invalidParametersFormat('`username` must be the name of the account to erase.');
    }
    if (dryRun != null && typeof dryRun !== 'boolean') return errors.invalidParametersFormat('`dryRun` must be true or false.', { dryRun });
    // The record names the account (its id and the keyed hash of its name), also when the act is refused.
    setAuditDetails(context, { target: { username }, diff: { dryRun: dryRun === true } });
    const canDelete = config.get('user-account:delete');
    if (!Array.isArray(canDelete) || !canDelete.includes('adminToken')) {
      return errors.forbidden('Account deletion by an administrator is switched off on this core (`user-account.delete` does not list adminToken).');
    }
    if (stepUpMissing(context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
    // The account's data lives on its home core: only that core erases it.
    if (!platform.isSingleCore) {
      const home = await platform.getUserCore(username);
      if (home != null && home !== platform.coreId) {
        return errors.invalidOperation('This account\'s home core answers this request: send it there.', { homeCoreUrl: platform.coreIdToUrl(home) });
      }
    }
    context.erasureTrigger = 'admin';
    context.erasureDryRun = dryRun === true;
  });

  /**
   * The deletion guards of the plugins: any objection refuses (a guard that
   * cannot answer objects too), whoever the subject.
   */
  const checkGuards = wrap(async (context: ErasureContext) => {
    const account = context.user;
    if (account == null) throw new Error('AF: the account was resolved');
    const objections = await runDeletionGuards({ id: account.id, username: account.username }, logger, { failClosed: true });
    if (objections.length === 0) return;
    const [first] = objections;
    return errors.invalidOperation(first.message, Object.assign({}, ...objections.map((o) => o.data)));
  });

  /** A step of the erasure, skipped on a dry run. */
  function unlessDryRun (step: Step): Step {
    return (context, params, result, next) => context.erasureDryRun === true ? next() : step(context, params, result, next);
  }

  function answer (context: ErasureContext, _params: Record<string, unknown>, result: ResultBag, next: Next) {
    result.erasure = { userId: context.user?.id, dryRun: context.erasureDryRun === true };
    next();
  }

  systemAPI.register('system.users.erase',
    auditAs('subject'),
    checkRequest,
    deletion.validateUserExists.bind(deletion),
    deletion.validateUserFilepaths.bind(deletion),
    checkGuards,
    ...(deletion.erasureSteps() as Step[]).map(unlessDryRun),
    answer,
    inActorTrail());
}
