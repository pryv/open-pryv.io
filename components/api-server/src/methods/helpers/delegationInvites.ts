/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { ready } from '@pryv/boiler';
import type { ConfigLike } from '@pryv/boiler';
import { getUsersRepository } from 'business/src/users/index.ts';
import { buildMallForCmc } from './cmcMall.ts';

/**
 * The delegation limits (`delegation.*` config, read at call time so a
 * change applies to the next call), and the deps of the handler that writes a
 * received invite, built in one place for the same-core delivery and the
 * core-to-core route.
 */

/** Pending invites one count read covers: a cap above it could never be checked. */
const MAX_INVITE_CAP = 500;

const DEFAULTS = Object.freeze({
  maxPendingInvitesReceived: 50,
  maxPendingInvitesSent: 20,
  accountCreationMaxPerDay: 20,
});

export type DelegationLimits = {
  /** Pending invites an account may hold as a delegate. */
  maxPendingInvitesReceived: number;
  /** Pending requests an account may have sent to delegates. */
  maxPendingInvitesSent: number;
  /** Whether `delegations.createAccount` follows the registration policy (invitation token, setup). */
  followRegistrationPolicy: boolean;
  /** Accounts one account may create through `delegations.createAccount` per day. */
  accountCreationMaxPerDay: number;
};

/** A positive integer, else the default (0 or below means the default, not "off"). */
function positive (value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

export function delegationLimits (config: ConfigLike): DelegationLimits {
  return {
    maxPendingInvitesReceived: Math.min(MAX_INVITE_CAP, positive(config.get('delegation:maxPendingInvitesReceived'), DEFAULTS.maxPendingInvitesReceived)),
    maxPendingInvitesSent: Math.min(MAX_INVITE_CAP, positive(config.get('delegation:maxPendingInvitesSent'), DEFAULTS.maxPendingInvitesSent)),
    followRegistrationPolicy: config.get('delegation:accountCreation:followRegistrationPolicy') !== false,
    accountCreationMaxPerDay: positive(config.get('delegation:accountCreation:maxPerDay'), DEFAULTS.accountCreationMaxPerDay),
  };
}

function nowSeconds (): number { return Math.floor(Date.now() / 1000); }

/** The deps of `delegation.handleSystemInvite` on this core (the only builder: same-core delivery and core-to-core route alike). */
export async function buildSystemInviteDeps (): Promise<{
  mall: unknown;
  now: () => number;
  resolveLocalUserId: (username: string) => Promise<string | null>;
  maxPendingInvitesReceived: number;
}> {
  const config = await ready();
  const mall = await buildMallForCmc();
  const usersRepository = await getUsersRepository();
  return {
    mall,
    now: nowSeconds,
    resolveLocalUserId: async (username: string) => {
      try {
        return (await usersRepository.getUserIdForUsername(username)) ?? null;
      } catch (_e) { return null; }
    },
    maxPendingInvitesReceived: delegationLimits(config).maxPendingInvitesReceived,
  };
}
