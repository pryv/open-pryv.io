/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The accounts of this core, as `GET /system/admin/users` (`system.listUsers`)
 * answers them and `bin/admin.js users list` prints them: one function for
 * both, so that the route and the shell tool list the same accounts with the
 * same fields.
 *
 * The accounts are those of this core's local index (the accounts it holds);
 * on a multi-core platform each entry also names the core the platform maps
 * the account to (`core`). Each entry holds the account fields the platform
 * shows (`isShown` in the account-field schema: its custom fields,
 * `storageUsed`, ...), never the hidden ones (`appId`, `invitationToken`,
 * `referer`) nor the password.
 */

import { getUsersLocalIndex } from 'storage';
import { getUsersRepository } from 'business/src/users/index.ts';
import { getPlatform } from 'platform';
import { accountMap, toFieldName } from 'business/src/system-streams/index.ts';

/** Most accounts in one page of the route. */
export const LIST_USERS_MAX_LIMIT = 1000;
/** Longest `search` of the users list (a username is at most 60 characters). */
export const USERNAME_SEARCH_MAX = 64;

export type ListedUser = { username: string; id: string; email: string | undefined; language: string | undefined; core?: string | null; [field: string]: unknown };

/**
 * Which accounts to list: `sorted` by username (else in the index's order),
 * those whose username starts with `search` (case-insensitive; null: all),
 * from `skip`, at most `limit` (null: no bound).
 */
export type UsersListQuery = { sorted: boolean; search: string | null; skip: number; limit: number | null };

export type UsersListDeps = {
  usersIndex: { getAllByUsername: () => Promise<Record<string, string>> };
  usersRepository: { getUserById: (userId: string) => Promise<{ email?: string; language?: string; getReadableAccount: () => Record<string, unknown> } | null | undefined> };
  platform: { isSingleCore: boolean; getUserCore: (username: string) => Promise<string | null | undefined>; coreIdToUrl: (coreId: string) => string };
};

/** A parameter of the route refused: `message` and `data` of the 400 answered. */
export class UsersListParamError extends Error {
  data: Record<string, unknown>;
  constructor (message: string, data: Record<string, unknown>) {
    super(message);
    this.data = data;
  }
}

/**
 * The query of the route's parameters: optional paging `limit` (1 to
 * LIST_USERS_MAX_LIMIT), `skip`, `search` (a prefix of the username), over
 * the usernames in order. Without any of them, every user, in the index's
 * order. Throws a UsersListParamError for a value out of range.
 */
export function usersListQueryOf (params: { limit?: unknown, skip?: unknown, search?: unknown }): UsersListQuery {
  const paged = params.limit != null || params.skip != null || params.search != null;
  const limit = params.limit == null ? LIST_USERS_MAX_LIMIT : (params.limit === '' ? NaN : Number(params.limit));
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_USERS_MAX_LIMIT) throw new UsersListParamError(`\`limit\` must be a whole number from 1 to ${LIST_USERS_MAX_LIMIT}.`, { limit: params.limit });
  const skip = params.skip == null ? 0 : (params.skip === '' ? NaN : Number(params.skip));
  if (!Number.isInteger(skip) || skip < 0) throw new UsersListParamError('`skip` must be a whole number, 0 or more.', { skip: params.skip });
  if (params.search != null && (typeof params.search !== 'string' || params.search.length > USERNAME_SEARCH_MAX)) {
    throw new UsersListParamError(`\`search\` must be a text of at most ${USERNAME_SEARCH_MAX} characters.`, { search: params.search });
  }
  if (!paged) return { sorted: false, search: null, skip: 0, limit: null };
  return { sorted: true, search: typeof params.search === 'string' ? params.search : null, skip, limit };
}

/**
 * The accounts of `query`, and `total`: those matching `search` (all of them
 * without it), before `skip` and `limit`. An account of the index whose
 * record is gone (being erased) is left out of `users`.
 */
export async function listUsers (deps: UsersListDeps, query: UsersListQuery): Promise<{ total: number; users: ListedUser[] }> {
  let entries = Object.entries(await deps.usersIndex.getAllByUsername());
  if (query.sorted) {
    const prefix = query.search != null ? query.search.toLowerCase() : '';
    entries = entries.filter(([username]) => username.toLowerCase().startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }
  const total = entries.length;
  entries = entries.slice(query.skip, query.limit == null ? undefined : query.skip + query.limit);
  const users: ListedUser[] = [];
  for (const [username, userId] of entries) {
    const user = await deps.usersRepository.getUserById(userId);
    if (user == null) continue;
    const entry: ListedUser = {
      ...user.getReadableAccount(),
      username,
      id: userId,
      email: user.email,
      language: user.language
    };
    // Multi-core: the core the platform maps this account to.
    if (!deps.platform.isSingleCore) {
      const coreId = await deps.platform.getUserCore(username);
      entry.core = coreId != null ? deps.platform.coreIdToUrl(coreId) : null;
    }
    users.push(entry);
  }
  return { total, users };
}

/**
 * The names of the fields an entry can hold: `username`, `id`, `email`,
 * `language`, the account fields the platform shows, and `core` on a
 * multi-core platform. Needs the configuration loaded (the account-field
 * schema).
 */
export function listedFieldNames (isSingleCore: boolean): string[] {
  const names = new Set(['username', 'id', 'email', 'language']);
  for (const [streamId, stream] of Object.entries(accountMap ?? {})) {
    const name = toFieldName(streamId);
    if (stream.isShown === true && name !== 'dbDocuments' && name !== 'attachedFiles') names.add(name);
  }
  if (!isSingleCore) names.add('core');
  return [...names];
}

/** The dependencies of `listUsers` as a process of this core has them (the shell tool). */
export async function usersListDeps (): Promise<UsersListDeps> {
  return { usersIndex: await getUsersLocalIndex(), usersRepository: await getUsersRepository(), platform: await getPlatform() };
}
