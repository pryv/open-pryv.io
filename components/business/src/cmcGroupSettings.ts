/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Settings of a group account (CMC group accounts: an account that holds
 * `member` accesses), set with `account.setGroupSettings`.
 *
 * Kept as the account field `cmcGroup`. Account fields keep every version, so
 * the history of the field is the record of who chose what and when. An
 * absent field, `null`, or an unknown value reads as the defaults: nothing to
 * migrate, and a group that never set it keeps the behaviour it always had.
 *
 * `memberAttribution`: what a member's chat reply discloses to the
 * counterparty (`content.sentBy` of the copy the counterparty receives):
 *   - `member` (default): the member's account, `{ username, host }`;
 *   - `pseudonym`: a stable pseudonymous id of the member within the group;
 *   - `none`: nothing.
 * The group's own copy always keeps the member's account.
 */

export const GROUP_SETTINGS_FIELD = 'cmcGroup';

export const MEMBER_ATTRIBUTIONS = Object.freeze(['member', 'pseudonym', 'none'] as const);
export type MemberAttribution = typeof MEMBER_ATTRIBUTIONS[number];
export const DEFAULT_MEMBER_ATTRIBUTION: MemberAttribution = 'member';

export type GroupSettings = { memberAttribution: MemberAttribution };

type AccountFieldStorage = {
  getAccountField (userId: string, field: string): Promise<unknown>;
  setAccountField (userId: string, field: string, value: unknown, createdBy: string, time?: number): Promise<unknown>;
};

/** The settings in effect for a stored value (defaults for anything absent or unknown). */
export function effectiveGroupSettings (stored: unknown): GroupSettings {
  const value = stored != null && typeof stored === 'object' && !Array.isArray(stored)
    ? (stored as { memberAttribution?: unknown }).memberAttribution
    : undefined;
  const memberAttribution = typeof value === 'string' && (MEMBER_ATTRIBUTIONS as readonly string[]).includes(value)
    ? value as MemberAttribution
    : DEFAULT_MEMBER_ATTRIBUTION;
  return { memberAttribution };
}

export function createGroupSettingsState (storage: AccountFieldStorage) {
  return {
    async get (userId: string): Promise<GroupSettings> {
      return effectiveGroupSettings(await storage.getAccountField(userId, GROUP_SETTINGS_FIELD));
    },

    /** Writes a new version of the field (the previous ones are kept). */
    async set (userId: string, settings: GroupSettings, createdBy: string): Promise<GroupSettings> {
      const value = effectiveGroupSettings(settings);
      await storage.setAccountField(userId, GROUP_SETTINGS_FIELD, value, createdBy);
      return value;
    }
  };
}
