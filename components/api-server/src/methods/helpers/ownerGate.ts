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

/**
 * Whether the subject is the admin key or a setup session: the two subjects
 * that hold every permission, platform-wide, and have no second factor to
 * give. Code that gives a subject the key's powers asks this, never "not a
 * session": any other kind (an administrator session, a signed core-to-core
 * call, a kind a later release adds) is judged by what it holds, so that an
 * unknown kind is the weakest subject (no platform-wide permission, the
 * second factor always missing, this core's accounts only).
 */
export function isKeyLike (subject: AdminSubject | undefined): boolean {
  return subject?.kind === 'key' || subject?.kind === 'setup';
}

/**
 * Whether `permission` is held from a grant at scope platform (the admin key
 * and the setup session hold every one; a signed core-to-core call holds its
 * route's permission only). Any other kind of subject: never.
 */
export function holdsPlatformPermission (subject: AdminSubject | undefined, permission: AdminPermission): boolean {
  if (subject == null || !subject.permissions.has(permission)) return false;
  if (isKeyLike(subject) || subject.kind === 'peer') return true;
  return subject.kind === 'session' && permissionsOf(subject.role ?? null, Date.now()).has(permission);
}

/**
 * Whether the subject lacks a recent second factor: an administrator session
 * whose factor is too old, and any kind of subject that cannot prove one. The
 * admin key, the setup session and a signed core-to-core call have none to
 * give (their acts need none).
 */
export function isStepUpMissing (subject: AdminSubject | undefined, config: { get: (key: string) => unknown }): boolean {
  if (subject == null || isKeyLike(subject) || subject.kind === 'peer') return false;
  if (subject.kind !== 'session') return true;
  // The gate always sets the session row of a session subject: without it, refuse.
  return subject.session == null || !isStepUpFresh(subject.session, Date.now(), readAdminConfig(config).session.stepUpMs);
}
