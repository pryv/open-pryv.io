/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createAddressBudget } from './reg/addressBudget.ts';

/**
 * Per-address budget of refused join requests (`POST /system/admin/cores/join`,
 * a route anyone can call: the join token's MAC is its only credential).
 *
 * Before the MAC, each request costs a read of the token file and a log line.
 * Every refused request (400 or 401) counts, per address bucket (see
 * addressBudget.ts); past REFUSALS_PER_WINDOW in a window opened by the first
 * refusal, every request from that address is answered 429 without being
 * read, until the window ends. An accepted join and a 503 do not count: a
 * joining core that retries a lost answer, or waits for the CA holder to be
 * able to sign, is never held back. The counters are per core.
 */

const REFUSALS_PER_WINDOW = 20;
const WINDOW_MS = 10 * 60 * 1000;

const budget = createAddressBudget({ namespace: 'core-join-refused-ip/', perWindow: REFUSALS_PER_WINDOW, windowMs: WINDOW_MS });

/** Seconds until `ip` may be served again when its budget is spent, else null. Does not count. */
function joinRefusalsSpent (ip: string | null | undefined): Promise<number | null> {
  return budget.check(ip);
}

/** Count one refused join request from `ip`. */
async function countJoinRefusal (ip: string | null | undefined): Promise<void> {
  await budget.reserve(ip);
}

/** Drop the counters written by this process (tests). */
function clear (): Promise<void> {
  return budget.clear();
}

export { joinRefusalsSpent, countJoinRefusal, clear, REFUSALS_PER_WINDOW, WINDOW_MS };
