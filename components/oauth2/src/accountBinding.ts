/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * A registry client registered with `accountBinding` serves the one account
 * the operator named (`bin/oauth-client.js bind <clientId> --username <name>`).
 * Its token endpoint grants other than `client_credentials` (a code exchange,
 * a refresh) are refused for any other account, and while no account is
 * bound: after an `unbind`, the former account's refresh tokens end at their
 * next use, on every core. The binding is one platform read, made for such
 * clients only; an unreadable binding throws (a server error, never a pass).
 */

import type { PlatformDB } from '../../../storages/interfaces/platformStorage/PlatformDB.ts';
import * as storage from './storage.ts';
import { audit } from './audit.ts';
import { isRegistryClient } from './clientRegistry.ts';

/** The audit reason of a token refused because the client does not serve the account. */
export const CLIENT_NOT_BOUND_TO_ACCOUNT = 'client-not-bound-to-account';

/**
 * Null when `client` is not bound to one account, or is bound to `userId`;
 * else the `invalid_grant` refusal, audited. Throws when the binding cannot
 * be read.
 */
export async function boundAccountRefusal (
  platform: PlatformDB, client: unknown, clientId: string, userId: string
): Promise<{ ok: false; status: number; error: string; description: string } | null> {
  if (client == null || !isRegistryClient(client as never) || (client as { accountBinding?: unknown }).accountBinding !== true) return null;
  const binding = await storage.getClientBinding(platform, clientId);
  if (binding != null && binding.userId === userId) return null;
  await audit('oauth.token.revoked', { clientId, userId, reason: CLIENT_NOT_BOUND_TO_ACCOUNT });
  return { ok: false, status: 400, error: 'invalid_grant', description: 'this application does not serve this account' };
}
