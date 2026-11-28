/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Why a developer API act was refused (nothing was written). The account API
 * methods (api-server `methods/oauthApps.ts`) answer `code` as the error id
 * with `httpStatus`, except `unavailable` (the generic "method unavailable"
 * answer), `unknown-client` (the generic unknown resource) and the two limits
 * (the generic "too many attempts", with `retryAfterSeconds`).
 */
export type DeveloperErrorCode =
  | 'unavailable'
  | 'unknown-client'
  | 'unknown-draft'
  | 'invalid-registration'
  | 'invalid-draft'
  | 'invalid-parameters'
  | 'not-applicable'
  | 'publisher-suspended'
  | 'publisher-not-validated'
  | 'publisher-row-unreadable'
  | 'publisher-name-locked'
  | 'developer-terms-not-accepted'
  | 'developer-terms-version-mismatch'
  | 'unknown-testers'
  | 'too-many-apps'
  | 'too-many-creations';

const STATUS: Record<DeveloperErrorCode, number> = {
  unavailable: 451,
  'unknown-client': 404,
  'unknown-draft': 404,
  'invalid-registration': 400,
  'invalid-draft': 400,
  'invalid-parameters': 400,
  'not-applicable': 400,
  'publisher-suspended': 403,
  'publisher-not-validated': 403,
  'publisher-row-unreadable': 409,
  'publisher-name-locked': 400,
  'developer-terms-not-accepted': 403,
  'developer-terms-version-mismatch': 400,
  'unknown-testers': 400,
  'too-many-apps': 429,
  'too-many-creations': 429,
};

export class DeveloperError extends Error {
  code: DeveloperErrorCode;
  httpStatus: number;
  data: Record<string, unknown>;
  constructor (code: DeveloperErrorCode, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.name = 'DeveloperError';
    this.code = code;
    this.httpStatus = STATUS[code];
    this.data = data;
  }
}
