/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { ResultBag } from './_types.ts';
import { auditAs, inActorTrail, setAuditDetails, wrap } from './helpers/adminAudit.ts';
import type { AdminAuditContext } from './helpers/adminAudit.ts';
import { managedStoreMounted, localAccount, accountStatus, createOrGetRoot, deleteRoot } from './helpers/managedStorageAccounts.ts';
import type { ManagedAccount } from './helpers/managedStorageAccounts.ts';
import { factory as errors } from 'errors';

/**
 * Methods of the managed store, account side (routes in
 * routes/system-admin-managed-storage.ts, entries in
 * routes/systemRoutes/managedStorage.ts, method ids declared in
 * audit/src/apiMethods/managedStorage.ts):
 *
 *   system.managedStorage.getAccount   managedStorage:read    `{ enabled, userId, streams, events }`
 *   system.managedStorage.createRoot   managedStorage:write   the account's root access (created, or the existing one)
 *   system.managedStorage.deleteRoot   managedStorage:write   the root and its children deleted; the data stays
 *
 * `managedStorage:write` needs a recent second factor from an administrator
 * session (the /system gate checks it). Every call is recorded in the
 * platform trail with the account (its id and the keyed hash of its name),
 * never a token. An account of another core, an unknown one, and every call
 * while this core does not mount the managed store answer 404, as the other
 * account routes (DELETE /system/users/:username) do.
 */

type Context = AdminAuditContext;

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  /** The account the call names, recorded as the act's target; or the refusal. */
  async function accountOf (context: Context, params: Record<string, unknown>): Promise<ManagedAccount | Error> {
    const extra = Object.keys(params).filter((k) => k !== 'username');
    if (extra.length > 0) return errors.invalidParametersFormat('Unknown parameter(s): ' + extra.join(', ') + '.', { parameters: extra });
    if (!managedStoreMounted()) return errors.unknownResource();
    const username = typeof params.username === 'string' && params.username.length <= 256 ? params.username : undefined;
    const account = await localAccount(username);
    if (account == null) {
      if (username != null) setAuditDetails(context, { target: { username } }, { lookUpAccount: false });
      return errors.unknownResource('user', username);
    }
    setAuditDetails(context, { target: { userId: account.id, username: account.username } }, { lookUpAccount: false });
    return account;
  }

  systemAPI.register('system.managedStorage.getAccount',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const account = await accountOf(context, params);
      if (account instanceof Error) return account;
      Object.assign(result, await accountStatus(account));
    }));

  systemAPI.register('system.managedStorage.createRoot',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const account = await accountOf(context, params);
      if (account instanceof Error) return account;
      const { created, access } = await createOrGetRoot(account);
      setAuditDetails(context, { diff: { created }, result: { accessId: access.id } });
      result.userId = account.id;
      result.access = access;
    }),
    inActorTrail());

  systemAPI.register('system.managedStorage.deleteRoot',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const account = await accountOf(context, params);
      if (account instanceof Error) return account;
      const deleted = await deleteRoot(account);
      if (deleted == null) return errors.unknownResource('root access');
      setAuditDetails(context, { result: { accessId: deleted.accessDeletion.id, related: deleted.relatedDeletions.map((r) => r.id) } });
      result.userId = account.id;
      result.accessDeletion = deleted.accessDeletion;
      result.relatedDeletions = deleted.relatedDeletions;
    }),
    inActorTrail());
}
