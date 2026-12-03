/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { ready } from '@pryv/boiler';
import type { ConfigLike } from '@pryv/boiler';
import { getUsersRepository } from 'business/src/users/index.ts';
import { constants as delegationConstants } from 'delegation';
import { buildMallForCmc } from './cmcMall.ts';

/**
 * The delegation limits (`delegation.*` config, read at call time so a
 * change applies to the next call), and the deps of the handler that writes a
 * received invite, built in one place for the same-core delivery and the
 * core-to-core route.
 */

/** Pending invites one count read covers: a cap above it could never be checked. */
const MAX_INVITE_CAP = 500;

/** The defaults: one source, the delegation plugin's constants. */
const DEFAULTS = Object.freeze({
  maxPendingInvitesReceived: delegationConstants.DEFAULT_MAX_PENDING_INVITES_RECEIVED as number,
  maxPendingInvitesSent: delegationConstants.DEFAULT_MAX_PENDING_INVITES_SENT as number,
  accountCreationMaxPerDay: delegationConstants.DEFAULT_ACCOUNT_CREATION_MAX_PER_DAY as number,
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

/**
 * A count: a positive integer as is (a decimal string too, as an environment
 * variable sets it); absent, 0 or below means the default (not "off"); any
 * other value is a problem (the default is used meanwhile).
 */
function count (key: string, value: unknown, fallback: number, problems: string[]): number {
  if (value == null) return fallback;
  const n = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) {
    problems.push(key + ': ' + JSON.stringify(value) + ' is not an integer');
    return fallback;
  }
  return n > 0 ? n : fallback;
}

/** A switch: a boolean (or `"true"` / `"false"`); absent means the default; any other value is a problem. */
function flag (key: string, value: unknown, fallback: boolean, problems: string[]): boolean {
  if (value == null) return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 'false') return value === 'true';
  problems.push(key + ': ' + JSON.stringify(value) + ' is not true or false');
  return fallback;
}

/** The limits and the problems of the configuration (checked at start: a problem refuses the start). */
export function describeDelegationLimits (config: ConfigLike): { value: DelegationLimits; problems: string[] } {
  const problems: string[] = [];
  const value = {
    maxPendingInvitesReceived: Math.min(MAX_INVITE_CAP, count('delegation.maxPendingInvitesReceived',
      config.get('delegation:maxPendingInvitesReceived'), DEFAULTS.maxPendingInvitesReceived, problems)),
    maxPendingInvitesSent: Math.min(MAX_INVITE_CAP, count('delegation.maxPendingInvitesSent',
      config.get('delegation:maxPendingInvitesSent'), DEFAULTS.maxPendingInvitesSent, problems)),
    followRegistrationPolicy: flag('delegation.accountCreation.followRegistrationPolicy',
      config.get('delegation:accountCreation:followRegistrationPolicy'), true, problems),
    accountCreationMaxPerDay: count('delegation.accountCreation.maxPerDay',
      config.get('delegation:accountCreation:maxPerDay'), DEFAULTS.accountCreationMaxPerDay, problems),
  };
  return { value, problems };
}

export function delegationLimits (config: ConfigLike): DelegationLimits {
  return describeDelegationLimits(config).value;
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
