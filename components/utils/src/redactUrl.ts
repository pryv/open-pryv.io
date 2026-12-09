/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * A request URL as it may be logged, with credentials replaced by `***`:
 * - query values: `auth` (the only way an <img> tag or a plain link can send an
 *   access token), `readToken` (attachment links), the one-time tokens of the
 *   reset / verification / MFA links, `key` / `poll` (the access-request
 *   key and its poll URL, as the auth page receives them), and `code` /
 *   `state` (an authorization-code callback, e.g. single sign-on), and
 *   `blindedValue` (an external id: no route takes it in a query, this only
 *   keeps a mistaken client's value out of the log), `targetUsername`
 *   (the account an administrator searches the platform trail for) and
 *   `search` (the username prefix of the administrators' account list);
 * - the access-request key in the poll path (`/reg/access/<key>`, or
 *   `/access/<key>` behind the register host): the key alone fetches the
 *   granted token (`/access/invitationtoken/...` is another route, kept);
 * - the account name an administrator reads: `/reg/admin/users/<username>`
 *   (or `/admin/users/<username>` behind the register host) and
 *   `/system/user-info/<username>` (the administration records name an account
 *   by its keyed hash only; the request log must not name it in clear), and the
 *   account name of the administration acts on an account:
 *   `/system/users/<username>[/mfa]`, `/system/admin/roles/by-username/<username>`
 *   and `/users/<username>` (account deletion).
 * The boiler's log masking (`boiler/src/logging.ts`) hides the same query
 * values in any logged text: keep both lists in step.
 */
function redactUrl (url: string | undefined | null): string {
  if (url == null) return '';
  const queryAt = url.search(/[?#]/);
  const path = queryAt < 0 ? url : url.slice(0, queryAt);
  const rest = queryAt < 0 ? '' : url.slice(queryAt);
  const shownPath = path
    .replace(/(\/access\/)(?!invitationtoken(?:\/|$))[^/]+/i, '$1***')
    .replace(/^((?:[a-z][a-z0-9+.-]*:\/\/[^/]+)?(?:\/reg)?\/admin\/users\/)[^/]+/i, '$1***')
    .replace(/^((?:[a-z][a-z0-9+.-]*:\/\/[^/]+)?\/system\/user-info\/)[^/]+/i, '$1***')
    .replace(/^((?:[a-z][a-z0-9+.-]*:\/\/[^/]+)?\/system\/users\/)[^/]+/i, '$1***')
    .replace(/^((?:[a-z][a-z0-9+.-]*:\/\/[^/]+)?\/system\/admin\/roles\/by-username\/)[^/]+/i, '$1***')
    .replace(/^((?:[a-z][a-z0-9+.-]*:\/\/[^/]+)?\/users\/)[^/]+/i, '$1***');
  return shownPath + rest.replace(/([?&](?:auth|readToken|resetToken|verifyToken|mfaToken|token|key|poll|code|state|blindedValue|targetUsername|search)=)[^&#]*/gi, '$1***');
}

export { redactUrl };
