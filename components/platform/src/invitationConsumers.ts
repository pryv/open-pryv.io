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
 * that rule (plain usernames in hashed mode), for `bin/platform-pii-migrate.js`,
 * and re-keys the tokens under a new pepper, for `bin/platform-pii-rotate.js`.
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

export interface InvitationConsumerRotation {
  /** Invitation rows naming one of the accounts by its outgoing-pepper token. */
  rows: number;
  /** Accounts with at least one such row. */
  accounts: number;
}

/**
 * Pepper rotation: the rows naming an account by its username token under the
 * outgoing pepper get its token under the new pepper. `rekeys` maps each old
 * token to the new one (the accounts the rotating core hosts). The rows are
 * read once; then one conditional update per account found, none with
 * `dryRun` (counts only). Rows already holding a new token match no old one,
 * so a second run writes nothing.
 */
export async function rotateInvitationConsumers (
  platformDB: Pick<PlatformDB, 'getAllInvitationTokens' | 'reassignInvitationConsumer'>,
  rekeys: Map<string, string>,
  dryRun: boolean
): Promise<InvitationConsumerRotation> {
  const found = new Map<string, { to: string, count: number }>();
  for (const row of await platformDB.getAllInvitationTokens()) {
    const consumedBy = row.consumedBy;
    if (typeof consumedBy !== 'string') continue;
    const to = rekeys.get(consumedBy);
    if (to == null || to === consumedBy) continue;
    const entry = found.get(consumedBy);
    if (entry == null) found.set(consumedBy, { to, count: 1 });
    else entry.count++;
  }
  let rows = 0;
  for (const [from, { to, count }] of found) {
    if (!dryRun) await platformDB.reassignInvitationConsumer(from, to);
    rows += count;
  }
  return { rows, accounts: found.size };
}
