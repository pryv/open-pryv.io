/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * What the sweep does with a suspended account (`account.autoDeletion.suspension`).
 * Pure: time comes in as `now`.
 *
 * A suspended account is locked from its deadline to its erasure. Its holder
 * gets out of it only by reactivating it (`account.reactivate`): use of the
 * account is not looked at any more. The operator gets it out by changing or
 * removing the policy that suspended it (the schedule then restarts), or by
 * resetting it (`system.autoDeletion.reset`).
 */

import type { Bookkeeping, Suspension } from './state.ts';
import type { Policy } from './deadline.ts';
import { DAY_SECONDS } from './deadline.ts';

/**
 *  - `lift`: the policy that suspended the account no longer applies as it was;
 *  - `erase`: the grace is over;
 *  - `notify`: the suspension mail has not gone out yet;
 *  - `final-notice`: the day before the erasure (graces of 2 days and more);
 *  - `wait`: nothing to do.
 */
export type SuspensionStep = 'lift' | 'erase' | 'notify' | 'final-notice' | 'wait';

/** Whether the effective policy is still the one the schedule row was written under. */
export function samePolicy (applied: Bookkeeping['appliedPolicy'], policy: Policy | null): boolean {
  if (policy == null || policy.mode === 'never' || policy.action !== 'delete') return false;
  return applied.source === policy.source && applied.mode === policy.mode &&
    (applied.inactivityDays ?? null) === (policy.inactivityDays ?? null) &&
    (applied.date ?? null) === (policy.date ?? null);
}

/** Whether a final notice is due for this suspension at `now`. */
export function finalNoticeDue (s: Suspension, now: number): boolean {
  return s.finalNoticeAt == null && s.eraseAt - s.at >= 2 * DAY_SECONDS && now >= s.eraseAt - DAY_SECONDS;
}

export function suspensionStep (input: { prev: Bookkeeping & { suspended: Suspension }; policy: Policy | null; now: number }): SuspensionStep {
  const { prev, policy, now } = input;
  const s = prev.suspended;
  if (!samePolicy(prev.appliedPolicy, policy)) return 'lift';
  if (now >= s.eraseAt) return 'erase';
  if (s.notifiedAt == null) return 'notify';
  if (finalNoticeDue(s, now)) return 'final-notice';
  return 'wait';
}

/** The suspension of an account due at `now`, with `graceDays` of grace. */
export function suspend (now: number, graceDays: number): Suspension {
  return { at: now, eraseAt: now + graceDays * DAY_SECONDS };
}
