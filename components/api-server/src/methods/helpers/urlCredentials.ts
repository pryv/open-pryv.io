/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * A text (an error message to log) with the user-info part of every URL in it
 * removed: `https://<token>@host/` becomes `https://host/`. A Pryv endpoint
 * carries its access token there.
 */
export function withoutUrlCredentials (text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/gi, '$1');
}
