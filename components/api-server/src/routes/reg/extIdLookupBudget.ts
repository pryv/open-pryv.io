/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { factory as errors } from 'errors';
import { createAddressBudget } from './addressBudget.ts';
import type { AddressBudget } from './addressBudget.ts';

/**
 * Budgets of the external-id probes. Per address: `POST /reg/ext-id/cores`
 * (each lookup counts) and the claim refusals of `account.externalIds.claim` /
 * `.replace` (each 409 counts, a successful claim does not), and the "not the
 * holder" refusals of a forced auth-request accept (externalIdCheck.ts, which
 * checks the budget before it runs). Per account: the claim refusals. Whoever holds a namespace key can compute candidate
 * values for a low-entropy id space; the budgets bound how fast an address, or
 * an account, can test them. The claim methods count their refusals
 * themselves, whatever the transport (HTTP, batch call, socket.io).
 *
 * The address budget is shared by lookups and claims: ten of them from one
 * address (users behind one NAT, a bridge server) refuse that address's claims,
 * successful ones too, until the window ends (at most a minute). A claim is
 * checked before it runs and counted only once refused (a success must not
 * count), so claims sent at the same time can exceed the budget by their
 * concurrency.
 */

const PROBES_PER_WINDOW = 10;
const WINDOW_MS = 60 * 1000;

const addressBudget = createAddressBudget({ namespace: 'ext-id-probe-ip/', perWindow: PROBES_PER_WINDOW, windowMs: WINDOW_MS });
const extIdAccountBudget = createAddressBudget({ namespace: 'ext-id-probe-account/', perWindow: PROBES_PER_WINDOW, windowMs: WINDOW_MS, keyIsAddress: false });

/** The per-address budget; its `clear` (tests) drops the per-account counters too. */
const extIdLookupBudget: AddressBudget = {
  reserve: (ip) => addressBudget.reserve(ip),
  check: (ip) => addressBudget.check(ip),
  async clear () {
    await addressBudget.clear();
    await extIdAccountBudget.clear();
  }
};

/** The 429 of an address or an account over its external-id probe budget. */
function tooManyExtIdProbes (retryAfterSeconds: number) {
  return errors.tooManyAttempts(retryAfterSeconds, {
    message: `Too many external-id lookups or refused claims; retry in ${retryAfterSeconds} s.`,
    data: { retryAfterSeconds }
  });
}

export { extIdLookupBudget, extIdAccountBudget, tooManyExtIdProbes, PROBES_PER_WINDOW, WINDOW_MS };
