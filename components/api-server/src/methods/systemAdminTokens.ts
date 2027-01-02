/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { ResultBag } from './_types.ts';
import { auditAs, actorOf, auditAdminAct, setAuditDetails, inActorTrail, wrap } from './helpers/adminAudit.ts';
import type { AdminAuditContext } from './helpers/adminAudit.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import { TOKEN_PERMISSIONS } from 'business/src/admin/permissions.ts';
import type { AdminPermission } from 'business/src/admin/permissions.ts';
import { readRoleRow, hasActiveGrant } from 'business/src/admin/roles.ts';
import { readAdminConfig } from 'business/src/admin/config.ts';
import { mintToken, listTokens, revokeToken, isTokenName, isTokenIdInput, holderRecentlyRevoked, tokenHereContext, TokenLimitError, DAY_MS, MAX_LIVE_TOKENS } from 'business/src/admin/tokens.ts';
import { coreIdOf } from 'business/src/platformConfig/boot.ts';
import { factory as errors } from 'errors';
import { ready } from '@pryv/boiler';
import * as storages from 'storages';

/**
 * Methods of the script tokens (routes in routes/system-admin-tokens.ts,
 * method ids declared in audit/src/apiMethods/adminTokens.ts; the tokens
 * themselves: business/src/admin/tokens.ts).
 *
 *   system.adminTokens.create   mint (an administrator session of a platform owner, a recent second factor)
 *   system.adminTokens.list     every token: its row's state, and whether this core takes it now (`here`); not recorded
 *   system.adminTokens.delete   revoke (a platform owner with a recent second factor, or the admin key)
 *
 * A mint is refused, with its target recorded, when this core does not take
 * script tokens (`admin.scriptTokens.accept`), a permission is outside the
 * allow-list, the lifetime exceeds this core's cap, the holder (default: the
 * caller) holds no active grant or had its sessions revoked under a minute
 * ago (the token would be refused), or the platform holds MAX_LIVE_TOKENS live
 * tokens. The secret is answered once, never stored nor recorded.
 */

type TokensContext = AdminAuditContext;

const MINT_PARAMS = ['name', 'permissions', 'expiresInDays', 'holderUserId'];
const USER_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
/** The default lifetime of a token, within this core's cap. */
export const DEFAULT_TOKEN_DAYS = 90;

const TOKEN_PERMISSION_SET: ReadonlySet<string> = new Set<string>(TOKEN_PERMISSIONS);

function invalidOperation (message: string, id: string) {
  return errors.invalidOperation(message, { id });
}

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  const config = await ready();
  const store = (): AdminStore => storages.platformDB as AdminStore;

  systemAPI.register('system.adminTokens.create',
    auditAs('subject'),
    wrap(async (context: TokensContext, params, result: ResultBag) => {
      const extra = Object.keys(params).filter((k) => !MINT_PARAMS.includes(k));
      if (extra.length > 0) return errors.invalidParametersFormat('Unknown parameter(s): ' + extra.join(', ') + '.', { parameters: extra });
      const subject = context.adminSubject;
      const holder = params.holderUserId ?? subject?.userId;
      const { name, permissions, expiresInDays } = params;
      // The platform trail names the holder and what was asked, also when the mint is refused.
      const askedName = isTokenName(name) ? name : null;
      setAuditDetails(context, {
        target: typeof holder === 'string' && USER_ID_RE.test(holder) ? { userId: holder } : undefined,
        diff: {
          tokenName: askedName,
          permissions: Array.isArray(permissions) ? permissions.filter((p) => TOKEN_PERMISSION_SET.has(p)) : null,
          expiresInDays: typeof expiresInDays === 'number' ? expiresInDays : null
        }
      });
      const tokensConfig = readAdminConfig(config).scriptTokens;
      if (!tokensConfig.accept) {
        return invalidOperation('This core does not take script tokens (admin.scriptTokens.accept is false in its configuration): mint on a core that does.', 'script-tokens-off');
      }
      if (!isTokenName(name)) return errors.invalidParametersFormat('`name` must be 1 to 64 of A-Z a-z 0-9, space, ".", "_" or "-".', { name: typeof name === 'string' ? name.slice(0, 80) : name });
      if (!Array.isArray(permissions) || permissions.length === 0 || !permissions.every((p) => TOKEN_PERMISSION_SET.has(p)) || new Set(permissions).size !== permissions.length) {
        return errors.invalidParametersFormat('`permissions` must be a non-empty list of distinct names among: ' + TOKEN_PERMISSIONS.join(', ') + ' (a script token is read-only).', { allowed: [...TOKEN_PERMISSIONS] });
      }
      const cap = tokensConfig.maxTtlDays;
      const days = expiresInDays ?? Math.min(DEFAULT_TOKEN_DAYS, cap);
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > cap) {
        return errors.invalidParametersFormat('`expiresInDays` must be a whole number of days from 1 to ' + cap + ' (admin.scriptTokens.maxTtlDays of this core).', { maxTtlDays: cap });
      }
      if (typeof holder !== 'string' || !USER_ID_RE.test(holder)) {
        return errors.invalidParametersFormat('`holderUserId` must be an account id, 1 to 128 of A-Z a-z 0-9 . _ - (GET /system/admin/roles/by-username/:username gives it).', {});
      }
      const now = Date.now();
      const holderRole = await readRoleRow(store(), holder);
      if (!hasActiveGrant(holderRole, now)) {
        return invalidOperation('The holder of a script token must hold an administrator role now: grant it one first (a token gives what the holder\'s grants give, on each core).', 'holder-without-role');
      }
      // A token minted now would already be refused: the holder's sessions (and tokens) were revoked under a minute ago.
      if (holderRecentlyRevoked(holderRole, now)) {
        return invalidOperation('The holder\'s sessions and script tokens were revoked less than a minute ago (bin/admin.js sessions revoke): a token minted now would be refused too; mint it in a minute.', 'holder-recently-revoked');
      }
      let minted;
      try {
        minted = await mintToken(store(), {
          name,
          holder,
          permissions: permissions as AdminPermission[],
          now,
          expiresAt: now + days * DAY_MS,
          createdBy: actorOf(subject),
          createdOn: coreIdOf(config)
        });
      } catch (err) {
        if (err instanceof TokenLimitError) return invalidOperation(err.message, err.id);
        throw err;
      }
      const view = minted.view;
      setAuditDetails(context, {
        target: { tokenId: view.id, userId: holder },
        diff: { tokenName: view.name, permissions: view.permissions, expiresAt: view.expiresAt }
      });
      result.token = view;
      result.secret = minted.token;
      await auditAdminAct(holder, 'admin.token.created', { tokenId: view.id, tokenName: view.name, permissions: view.permissions, expiresAt: view.expiresAt, createdBy: view.createdBy });
    }),
    inActorTrail());

  systemAPI.register('system.adminTokens.list',
    auditAs('subject'),
    wrap(async (_context: TokensContext, _params, result: ResultBag) => {
      result.tokens = await listTokens(store(), Date.now(), tokenHereContext(config));
      result.maxLiveTokens = MAX_LIVE_TOKENS;
    }));

  systemAPI.register('system.adminTokens.delete',
    auditAs('subject'),
    wrap(async (context: TokensContext, params, result: ResultBag) => {
      const id = params.tokenId;
      if (!isTokenIdInput(id)) return errors.unknownResource('script token', typeof id === 'string' ? id.slice(0, 64) : undefined);
      setAuditDetails(context, { target: { tokenId: id.slice(0, 16) } });
      const done = await revokeToken(store(), id, { now: Date.now(), by: actorOf(context.adminSubject) });
      if (done.outcome === 'unknown') return errors.unknownResource('script token', id);
      if (done.outcome === 'ambiguous') {
        return invalidOperation(`${done.count} script tokens start with this id: give a longer prefix of the token's hash (17 to 64 hex characters).`, 'ambiguous-token-id');
      }
      const view = done.view;
      setAuditDetails(context, { target: { tokenId: view.id, userId: view.holder }, diff: { alreadyRevoked: done.outcome === 'already-revoked' } });
      result.token = view;
      if (done.outcome === 'revoked') {
        await auditAdminAct(view.holder, 'admin.token.revoked', { tokenId: view.id, tokenName: view.name, revokedBy: view.revokedBy });
      }
    }),
    inActorTrail());
}
