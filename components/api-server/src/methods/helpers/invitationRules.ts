/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { APIError } from 'errors';

/**
 * The rules of invitation-token creation shared by `system.invitations.create`
 * and the legacy admin-key route `GET /reg/admin/invitations/post`.
 */

/**
 * Most invitation rows stored, consumed ones included: every registration
 * reads them all. Past it a creation answers 409 `invitations-limit`.
 */
export const MAX_INVITATION_ROWS = 10_000;
export const MAX_DESCRIPTION_LENGTH = 500;

/**
 * Whether a text holds a control character (C0, DEL, C1) or a bidirectional
 * control (U+202A-U+202E, U+2066-U+2069): a description is answered to other
 * administrators, where such characters can change how a line reads.
 */
export function hasControlCharacter (text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
  }
  return false;
}

/** Whether a description is accepted: a text of at most MAX_DESCRIPTION_LENGTH characters, without control characters. */
export function isValidInvitationDescription (description: unknown): description is string {
  return typeof description === 'string' && description.length <= MAX_DESCRIPTION_LENGTH && !hasControlCharacter(description);
}

/** The 409 `invitations-limit` when `count` more rows would pass MAX_INVITATION_ROWS (`stored` now), else null. */
export function invitationsLimitError (stored: number, count: number): APIError | null {
  if (stored + count <= MAX_INVITATION_ROWS) return null;
  return new APIError('invitations-limit',
    `At most ${MAX_INVITATION_ROWS} invitation tokens are stored, consumed ones included (${stored} now): ` +
    'delete consumed or unused tokens first.',
    { httpStatus: 409, data: { limit: MAX_INVITATION_ROWS, stored } });
}
