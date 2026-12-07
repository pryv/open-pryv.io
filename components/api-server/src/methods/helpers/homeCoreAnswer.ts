/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { coreUrls } from 'utils';
import type { CoreUrlPlatform } from 'utils';
import { factory as errors } from 'errors';
import { getLogger } from '@pryv/boiler';

/**
 * The answers of the administrator calls served by another core (the
 * account's home core, or the core holding an external id): they name that
 * core's URL, as a 307 or in `data.homeCoreUrl`. When the platform has no
 * usable url for it (none, or this core's own, which would send the client
 * back here in a loop), they answer 503 `api-unavailable` instead, as the
 * registry redirects do.
 */

const logger = getLogger('home-core-answer');

export const HOME_CORE_MESSAGE = 'This account\'s home core answers this request: send it there.';
const NO_ADDRESS_HINT = ' (set `core.url` on that core, or `dns.domain` platform-wide)';

/** 503 `api-unavailable`, logged: the other core has no usable url. */
export function noKnownAddress (what: string, message: string = 'The core hosting this account has no known address: retry later.') {
  logger.warn('no usable url for ' + what + NO_ADDRESS_HINT);
  return errors.apiUnavailable(message);
}

/**
 * The error of a request for an account whose home core is `coreId`, another
 * core: 400 `invalid-operation` with `data.homeCoreUrl`, or 503
 * `api-unavailable` when that core has no usable url.
 */
export function homeCoreError (platform: CoreUrlPlatform, coreId: string, message: string = HOME_CORE_MESSAGE) {
  const url = coreUrls.usableCoreUrlOf(platform, coreId);
  if (url == null) return noKnownAddress('core ' + JSON.stringify(coreId));
  return errors.invalidOperation(message, { homeCoreUrl: url });
}
