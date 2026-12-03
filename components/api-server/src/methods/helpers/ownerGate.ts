/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import { readAdminConfig } from 'business/src/admin/config.ts';
import { isStepUpFresh } from 'business/src/admin/sessions.ts';
import { permissionsOf } from 'business/src/admin/roles.ts';
import type { AdminPermission } from 'business/src/admin/permissions.ts';

/**
 * Checks of an administration act that needs more than its route's
 * permission, made by its handler so that the refusal is recorded with its
 * target.
 */

export const STEP_UP_MESSAGE = 'This act needs a recent second factor: renew it with POST /system/admin/session/step-up, then repeat the request.';

/** Whether `permission` is held from a grant at scope platform (the admin key and the setup session hold every one). */
export function holdsPlatformPermission (subject: AdminSubject | undefined, permission: AdminPermission): boolean {
  if (subject == null || !subject.permissions.has(permission)) return false;
  return subject.kind !== 'session' || permissionsOf(subject.role ?? null, Date.now()).has(permission);
}

/** Whether an administrator session lacks a recent second factor (the other subjects have none to give). */
export function isStepUpMissing (subject: AdminSubject | undefined, config: { get: (key: string) => unknown }): boolean {
  if (subject?.kind !== 'session') return false;
  // The gate always sets the session row of a session subject: without it, refuse.
  return subject.session == null || !isStepUpFresh(subject.session, Date.now(), readAdminConfig(config).session.stepUpMs);
}
