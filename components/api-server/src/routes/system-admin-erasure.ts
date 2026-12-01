/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { Application, Response, NextFunction } from 'express';
import type { PryvRequest } from './_types.ts';
import * as Paths from './Paths.ts';
import methodCallback from './methodCallback.ts';
import { contentType, setMethodId } from 'middleware';

/**
 * Account erasure by an administrator. The route has its entry in
 * `systemRoutes/accountErasure.ts`; the /system gate authenticated the caller
 * and the lockdown step checked the `users` capability first.
 *
 *   POST /system/admin/users/erase { username, dryRun? }   users:erase (owner; recent second factor)
 *
 * The account is named in the body, never in the path: no request log or
 * proxy log holds it. Method: `methods/systemAdminErasure.ts`.
 */
export default function systemAdminErasure (expressApp: Application, app: { systemAPI: { call: (...args: unknown[]) => unknown } }): void {
  const systemAPI = app.systemAPI;
  expressApp.post(Paths.System + '/admin/users/erase', contentType.json, setMethodId('system.users.erase'),
    (req: PryvRequest, res: Response, next: NextFunction) => {
      res.set('Cache-Control', 'no-store');
      const body = req.body != null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      systemAPI.call(req.context, Object.assign({}, body), methodCallback(res, next, 200));
    });
}
