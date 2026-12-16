/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account auto-deletion setting (personal token only): delete the account at
 * a date the holder picks, or after a period without use, with reminders.
 *
 * Only the account's own login sets it (never a delegated session). Arming a
 * schedule or bringing the deletion nearer needs the account password;
 * clearing it or moving it later does not. Every change is confirmed by mail,
 * clearing included, and that mail is the first notice of the schedule.
 */

import { ready, getLogger } from '@pryv/boiler';
import timestamp from 'unix-timestamp';
import type { MethodNext as Next, ResultBag } from './_types.ts';
import type { MethodContext } from 'business/src/MethodContext.ts';
import { factory as errors, APIError } from 'errors';
import { isDelegationDerivedAccess } from 'delegation';
import { getStorageLayer } from 'storage';
import { getUsersRepository } from 'business/src/users/index.ts';
import { DAY_SECONDS, withNotice, effectivePolicy } from 'business/src/autoDeletion/deadline.ts';
import type { Policy } from 'business/src/autoDeletion/deadline.ts';
import type { Setting, Action } from 'business/src/autoDeletion/state.ts';
import { basicAccessAuthorizationCheck, getParamsValidation, requirePersonalAccess } from './helpers/commonFunctions.ts';
import * as methodsSchema from '../schema/accountAutoDeletionMethods.ts';
import { createPasswordStepUp } from './helpers/passwordStepUp.ts';
import { getState, loadAccountFacts, computeSchedule, buildView, sendConfirmation } from './helpers/autoDeletion.ts';
import { autoDeletionConfig, availableActions, availableTriggers } from './helpers/autoDeletionPolicy.ts';
import { erasureStarted, erasureInProgress } from './helpers/autoDeletionAdminReset.ts';
import { getErasuresLocal } from 'business/src/auth/erasures.ts';
import cache from 'cache';

type Api = { register: (...args: unknown[]) => void };
type SetParams = {
  mode: 'default' | 'never' | 'date' | 'inactivity';
  date?: string;
  inactivityDays?: number;
  action?: Action;
  transfer?: unknown;
  acknowledgeNoReminders?: boolean;
  password?: string;
};
/**
 * How long a reactivation waits before it looks for a sweep write that
 * crossed it (milliseconds): one storage round trip of the sweep, not a
 * guarantee against a stalled write. The backstop is the use the reactivation
 * records (with access tracking on): a suspension written back later is lifted
 * by the next pass.
 */
const REACTIVATE_SETTLE_MS = 500;

// An instant: a calendar date, a time, and an offset or `Z`. A date alone
// is a different instant in every timezone, so it is refused.
const INSTANT = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)$/;

/** Pryv seconds of an ISO-8601 instant, or null (no offset, a date alone, a day the month does not have). */
export function parseInstant (value: string): number | null {
  const m = INSTANT.exec(value);
  if (m == null) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function asApiError (err: unknown) {
  return err instanceof APIError ? err : errors.unexpectedError(err);
}

function userOf (context: MethodContext): { id: string; username: string } {
  const user = context.user;
  if (user?.id == null) throw errors.unexpectedError('auto-deletion: method called without a loaded user');
  return { id: user.id, username: user.username };
}

/**
 * Whether going from the effective policy `prev` to `next` arms a schedule or
 * brings the deletion nearer (the password is then required). Judged on the
 * policy in effect, not the holder's own setting: leaving "never" for the
 * platform's preset arms one too.
 */
export function armsOrShortens (prev: Policy | null, next: Policy | null): boolean {
  if (next == null || (next.mode !== 'date' && next.mode !== 'inactivity')) return false;
  if (prev == null || prev.mode === 'never' || prev.mode !== next.mode) return true;
  if (prev.action === 'transfer' && next.action === 'delete') return true;
  if (next.mode === 'inactivity') return (next.inactivityDays as number) < (prev.inactivityDays as number);
  return (next.date as number) < (prev.date as number);
}

export default async function (api: Api) {
  const config = await ready();
  const logger = getLogger('methods:accountAutoDeletion');
  const storageLayer = await getStorageLayer();
  const checkPassword = createPasswordStepUp({
    config,
    profileStorage: storageLayer.profile,
    logger,
    mismatchError: () => errors.autoDeletionWrongPassword()
  });

  function checkEnabled (_context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
    if (!autoDeletionConfig(config).enabled) {
      return next(errors.unavailableMethod('Account auto-deletion is disabled on this platform.'));
    }
    next();
  }

  async function answerView (context: MethodContext, result: ResultBag): Promise<void> {
    const user = userOf(context);
    const adConfig = autoDeletionConfig(config);
    const state = await getState();
    const setting = await state.getSetting(user.id);
    const facts = await loadAccountFacts(config, user);
    const prev = await state.getBookkeeping(user.id);
    const now = timestamp.now();
    const schedule = computeSchedule(adConfig, setting, facts, prev, now);
    result.autoDeletion = buildView({ username: user.username, config, adConfig, setting, facts, prev, schedule, now });
  }

  api.register('account.getAutoDeletion',
    basicAccessAuthorizationCheck,
    checkEnabled,
    getParamsValidation(methodsSchema.get.params),
    requirePersonalAccess,
    async function getAutoDeletion (context: MethodContext, _params: unknown, result: ResultBag, next: Next) {
      try {
        await answerView(context, result);
        next();
      } catch (err) {
        next(asApiError(err));
      }
    }
  );

  api.register('account.setAutoDeletion',
    basicAccessAuthorizationCheck,
    checkEnabled,
    getParamsValidation(methodsSchema.set.params),
    requirePersonalAccess,
    function refuseDelegatedAccess (context: MethodContext, _params: unknown, _result: ResultBag, next: Next) {
      if (isDelegationDerivedAccess(context.access as unknown as Parameters<typeof isDelegationDerivedAccess>[0])) {
        return next(errors.autoDeletionDelegateRefused());
      }
      next();
    },
    async function setAutoDeletion (context: MethodContext, params: SetParams, result: ResultBag, next: Next) {
      try {
        const user = userOf(context);
        const adConfig = autoDeletionConfig(config);
        const now = timestamp.now();
        const state = await getState();
        const prevSetting = await state.getSetting(user.id);
        const facts = await loadAccountFacts(config, user);

        // The requested setting (null: follow the platform's policy).
        let setting: Setting | null = null;
        const mode = params.mode;
        if (mode !== 'date' && params.date != null) return next(errors.invalidParametersFormat('"date" is only used with mode "date".', { param: 'date' }));
        if (mode !== 'inactivity' && params.inactivityDays != null) return next(errors.invalidParametersFormat('"inactivityDays" is only used with mode "inactivity".', { param: 'inactivityDays' }));
        if (params.transfer != null && params.action !== 'transfer') return next(errors.invalidParametersFormat('"transfer" is only used with action "transfer".', { param: 'transfer' }));
        if (mode === 'never') {
          if (!adConfig.allowUserOptOut && adConfig.inactivity.defaultDays != null && facts.presetApplies) {
            return next(errors.autoDeletionOptOutNotAllowed());
          }
          setting = { mode: 'never', action: 'delete', updatedAt: now };
        } else if (mode === 'date' || mode === 'inactivity') {
          if (!adConfig.userOverride) {
            return next(errors.autoDeletionOverrideNotAllowed('user-override-disabled'));
          }
          const action: Action = params.action ?? 'delete';
          const actions = availableActions(config);
          if (!actions.includes(action)) return next(errors.autoDeletionActionNotAllowed(action, actions));
          setting = { mode, action, updatedAt: now };
          if (mode === 'date') {
            if (params.date == null) return next(errors.invalidParametersFormat('"date" is required with mode "date".', { param: 'date' }));
            const date = parseInstant(params.date);
            if (date == null) {
              return next(errors.invalidParametersFormat('"date" must be an ISO-8601 instant with a time and an offset or "Z" (e.g. 2027-06-01T23:59:59+02:00); a date alone is refused.', { param: 'date' }));
            }
            const earliest = now + adConfig.date.minLeadDays * DAY_SECONDS;
            if (date < earliest) {
              return next(errors.autoDeletionOutOfBounds(`"date" must be at least ${adConfig.date.minLeadDays} days from now.`, { param: 'date', minLeadDays: adConfig.date.minLeadDays }));
            }
            setting.date = date;
          } else {
            if (!availableTriggers(config).includes('inactivity')) {
              return next(errors.autoDeletionOverrideNotAllowed('inactivity-unavailable'));
            }
            const days = params.inactivityDays;
            if (days == null) return next(errors.invalidParametersFormat('"inactivityDays" is required with mode "inactivity".', { param: 'inactivityDays' }));
            const { minDays, maxDays } = adConfig.inactivity;
            if (days < minDays || days > maxDays) {
              return next(errors.autoDeletionOutOfBounds(`"inactivityDays" must be between ${minDays} and ${maxDays}.`, { param: 'inactivityDays', minDays, maxDays }));
            }
            setting.inactivityDays = days;
          }
          if (!facts.notifiable) {
            if (params.acknowledgeNoReminders !== true) {
              return next(errors.autoDeletionNoEmail(facts.mail === 'not-configured' ? 'mail-not-configured' : 'no-email'));
            }
            setting.acknowledgedNoReminders = true;
          }
        }
        const before = effectivePolicy(prevSetting, adConfig, facts.presetApplies);
        const after = effectivePolicy(setting, adConfig, facts.presetApplies);
        if (armsOrShortens(before, after)) {
          if (params.password == null) return next(errors.autoDeletionPasswordRequired());
          const passwordErr = await checkPassword(user, params.password, context.source?.ip);
          if (passwordErr != null) return next(passwordErr);
        }

        // The field keeps every version: clearing a setting that is not there
        // writes nothing.
        if (prevSetting != null || setting != null) {
          await state.setSetting(user.id, setting, context.access?.id ?? 'system');
        }

        // Schedule under the new setting; the confirmation is its first notice.
        const prev = await state.getBookkeeping(user.id);
        const schedule = computeSchedule(adConfig, setting, facts, prev, now);
        const b = schedule.evaluation.bookkeeping;
        await state.saveBookkeeping(user.id, prev, b);
        if (await sendConfirmation(config, user, facts, schedule, now) && b != null) {
          const noticed = withNotice(b, now);
          await state.saveBookkeeping(user.id, b, noticed);
          schedule.evaluation.bookkeeping = noticed;
        }
        result.autoDeletion = buildView({ username: user.username, config, adConfig, setting, facts, prev, schedule, now });
        next();
      } catch (err) {
        next(asApiError(err));
      }
    }
  );

  /**
   * The holder lifts the suspension of the account before its erasure (one of
   * the few calls a suspended account answers). No password: it only moves the
   * deletion later. The schedule restarts from now: an inactivity schedule
   * with its full reminders; a date the holder chose has passed, so that
   * setting is removed (the platform's policy applies again, from now). A
   * delegate may reactivate an inactivity schedule (the account's own use would
   * have kept it), never a date the holder chose. An erasure already started
   * wins (`erasure-in-progress`): the sweep reads the schedule again before its
   * first step, so one of the two sees the other.
   */
  api.register('account.reactivate',
    basicAccessAuthorizationCheck,
    checkEnabled,
    getParamsValidation(methodsSchema.reactivate.params),
    requirePersonalAccess,
    async function reactivate (context: MethodContext, _params: unknown, result: ResultBag, next: Next) {
      try {
        const user = userOf(context);
        const adConfig = autoDeletionConfig(config);
        const state = await getState();
        const prev = await state.getBookkeeping(user.id);
        if (prev?.suspended == null) {
          return next(errors.invalidOperation('This account is not suspended.', { reason: 'not-suspended' }));
        }
        const dateSchedule = prev.appliedPolicy.mode === 'date';
        if (dateSchedule && isDelegationDerivedAccess(context.access as unknown as Parameters<typeof isDelegationDerivedAccess>[0])) {
          return next(errors.autoDeletionDelegateRefused());
        }
        const erasures = await getErasuresLocal();
        if (await erasures.get(user.id) != null) return next(erasureInProgress());
        const now = timestamp.now();
        const prevSetting = await state.getSetting(user.id);
        const setting = dateSchedule && prevSetting?.mode === 'date' ? null : prevSetting;
        const facts = await loadAccountFacts(config, user);
        // A past date goes first (a retry then finds it gone); then the new
        // schedule, which lifts the lock: a sweep pass running now backs off
        // as soon as the row changed. The cache is busted right after the row,
        // in every process.
        if (setting !== prevSetting) await state.setSetting(user.id, setting, context.access?.id ?? 'system');
        const schedule = computeSchedule(adConfig, setting, facts, null, now);
        let b = schedule.evaluation.bookkeeping;
        try {
          await state.saveBookkeeping(user.id, prev, b);
        } finally {
          cache.unsetUserData(user.id);
        }
        const stillThere = async () => (await (await getUsersRepository()).getUsernameForUserId(user.id) as string | null) != null;
        if (await erasureStarted(erasures, user.id, stillThere)) return next(erasureInProgress());
        // A sweep pass that read the suspended row just before the write above
        // may write it back right after (its own re-read then came too early):
        // looked at again once that window is over, and written over.
        await new Promise((resolve) => setTimeout(resolve, REACTIVATE_SETTLE_MS));
        const after = await state.getBookkeeping(user.id);
        if (after?.suspended != null) {
          logger.warn(`auto-deletion: the reactivation of account "${user.username}" (${user.id}) was overwritten by a sweep pass: written again`);
          try {
            await state.saveBookkeeping(user.id, after, b);
          } finally {
            cache.unsetUserData(user.id);
          }
        }
        const dateCleared = setting !== prevSetting;
        if (await sendConfirmation(config, user, facts, schedule, now, { REACTIVATED: 'true', DATE_CLEARED: dateCleared ? 'true' : '' }) && b != null) {
          const noticed = withNotice(b, now);
          await state.saveBookkeeping(user.id, b, noticed);
          b = noticed;
          schedule.evaluation.bookkeeping = noticed;
        }
        logger.warn(`auto-deletion: account "${user.username}" (${user.id}) reactivated by its ${isDelegationDerivedAccess(context.access as unknown as Parameters<typeof isDelegationDerivedAccess>[0]) ? 'delegate' : 'holder'}` +
          `${dateCleared ? ', its past deletion date removed' : ''}; its schedule restarts`);
        // A reactivation is use of the account (as a sign-in records its own
        // use, login.ts): should a sweep write that crossed it put the
        // suspension back despite the settle above, the next pass sees this
        // use and lifts it again instead of erasing the account. Without access
        // tracking nothing is recorded, and the settle is the only cover.
        if (config.get('accessTracking:isActive') === true && context.access?.id != null) {
          const accessId = context.access.id;
          await new Promise<void>((resolve, reject) => storageLayer.accesses.updateOne(user, { id: accessId }, { lastUsed: timestamp.now() },
            (err: unknown) => (err != null ? reject(err) : resolve())));
        }
        result.autoDeletion = buildView({ username: user.username, config, adConfig, setting, facts, prev: b, schedule, now });
        result.reactivated = { dateCleared };
        next();
      } catch (err) {
        next(asApiError(err));
      }
    }
  );
}
