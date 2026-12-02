/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Group account settings (CMC group accounts): `account.getGroupSettings` /
 * `account.setGroupSettings`.
 *
 * Personal token only: the account's own login, or a delegate administrator's
 * token (owner-equivalent, as for approving a membership). A membership, an
 * app or a shared access is refused. The setting is kept as an account field
 * (business/src/cmcGroupSettings.ts), whose versions are the record of every
 * change. Setting it on an account that has no member yet is allowed: it
 * applies when members arrive.
 */

import type { MethodNext as Next, ResultBag } from './_types.ts';
import type { MethodContext } from 'business/src/MethodContext.ts';
import { factory as errors, APIError } from 'errors';
import { getUserAccountStorage } from 'storage';
import { createGroupSettingsState } from 'business/src/cmcGroupSettings.ts';
import type { MemberAttribution } from 'business/src/cmcGroupSettings.ts';
import { basicAccessAuthorizationCheck, getParamsValidation, requirePersonalAccess } from './helpers/commonFunctions.ts';
import * as methodsSchema from '../schema/accountGroupSettingsMethods.ts';

type Api = { register: (...args: unknown[]) => void };
type SetParams = { memberAttribution: MemberAttribution };

function asApiError (err: unknown) {
  return err instanceof APIError ? err : errors.unexpectedError(err);
}

function userIdOf (context: MethodContext): string {
  const id = context.user?.id;
  if (id == null) throw errors.unexpectedError('group settings: method called without a loaded user');
  return id;
}

async function getState () {
  return createGroupSettingsState(await getUserAccountStorage());
}

export default async function (api: Api) {
  api.register('account.getGroupSettings',
    basicAccessAuthorizationCheck,
    getParamsValidation(methodsSchema.get.params),
    requirePersonalAccess,
    async function getGroupSettings (context: MethodContext, _params: unknown, result: ResultBag, next: Next) {
      try {
        result.groupSettings = await (await getState()).get(userIdOf(context));
        next();
      } catch (err) {
        next(asApiError(err));
      }
    }
  );

  api.register('account.setGroupSettings',
    basicAccessAuthorizationCheck,
    getParamsValidation(methodsSchema.set.params),
    requirePersonalAccess,
    async function setGroupSettings (context: MethodContext, params: SetParams, result: ResultBag, next: Next) {
      try {
        result.groupSettings = await (await getState()).set(userIdOf(context), { memberAttribution: params.memberAttribution }, context.access?.id ?? 'system');
        next();
      } catch (err) {
        next(asApiError(err));
      }
    }
  );
}
