/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The `consumedBy` of an invitation row (`invitation/<sha256(token)>`) names
 * the account that registered with the token, in the same storage form as the
 * other platform rows: the username's HMAC token in `piiMode: hashed`, the
 * username in cleartext mode. This module rewrites the rows written before
 * that rule (plain usernames in hashed mode), for `bin/platform-pii-migrate.js`.
 */

import type { PlatformDB } from '../../../storages/interfaces/platformStorage/PlatformDB.ts';

/** `consumedBy` of an invitation whose account was deleted: never a username nor a token. */
export const INVITATION_CONSUMER_DELETED = '(deleted)';

/** The shape of a username token (lowercase hex HMAC-SHA-256). */
const HEX_64 = /^[0-9a-f]{64}$/;

export interface InvitationConsumerPlan {
  /** Plain usernames found in `consumedBy`, with the number of rows naming each. */
  consumers: Map<string, number>;
  /** Rows whose `consumedBy` is already a token or the deleted-account marker. */
  alreadyHashed: number;
}

/**
 * The invitation rows whose `consumedBy` still holds a plain username. Rows
 * not consumed are left out; rows holding a token or the deleted-account
 * marker are counted as already done, so a second run finds nothing.
 */
export async function planInvitationConsumerRehash (platformDB: Pick<PlatformDB, 'getAllInvitationTokens'>): Promise<InvitationConsumerPlan> {
  const plan: InvitationConsumerPlan = { consumers: new Map(), alreadyHashed: 0 };
  for (const row of await platformDB.getAllInvitationTokens()) {
    const consumedBy = row.consumedBy;
    if (typeof consumedBy !== 'string' || consumedBy === '') continue;
    if (consumedBy === INVITATION_CONSUMER_DELETED || HEX_64.test(consumedBy)) {
      plan.alreadyHashed++;
      continue;
    }
    plan.consumers.set(consumedBy, (plan.consumers.get(consumedBy) ?? 0) + 1);
  }
  return plan;
}

/**
 * Replace each plain username of the plan by its token, on every row naming
 * it (one conditional update per username). Returns the number of rows the
 * plan counted for the usernames rewritten.
 */
export async function applyInvitationConsumerRehash (
  platformDB: Pick<PlatformDB, 'reassignInvitationConsumer'>,
  hasher: { hashFor: (field: string, value: string) => string },
  plan: InvitationConsumerPlan
): Promise<number> {
  let rows = 0;
  for (const [username, count] of plan.consumers) {
    const token = hasher.hashFor('username', username);
    if (token === username) continue;
    await platformDB.reassignInvitationConsumer(username, token);
    rows += count;
  }
  return rows;
}
