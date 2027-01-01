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
 * Script token routes. Each route has its entry in `systemRoutes/tokens.ts`;
 * the /system gate authenticated the caller first. Methods in
 * `methods/systemAdminTokens.ts`.
 *
 *   POST   /system/admin/tokens { name, permissions, expiresInDays?, holderUserId? }   adminTokens:write (step-up), a session only
 *   GET    /system/admin/tokens                                                        adminTokens:read, or the admin key (break-glass)
 *   DELETE /system/admin/tokens/:tokenId                                               adminTokens:write (step-up), or the admin key (break-glass)
 *
 * Answers are never cached (the mint answers the secret).
 */
export default function systemAdminTokens (expressApp: Application, app: { systemAPI: { call: (...args: unknown[]) => unknown } }): void {
  const systemAPI = app.systemAPI;
  const base = Paths.System + '/admin/tokens';

  function call (req: PryvRequest, res: Response, next: NextFunction, params: Record<string, unknown>, status: number) {
    res.set('Cache-Control', 'no-store');
    systemAPI.call(req.context, params, methodCallback(res, next, status));
  }

  expressApp.post(base, contentType.json, setMethodId('system.adminTokens.create'),
    (req: PryvRequest, res: Response, next: NextFunction) => {
      const body = req.body != null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      call(req, res, next, Object.assign({}, body), 201);
    });
  expressApp.get(base, setMethodId('system.adminTokens.list'),
    (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, {}, 200));
  expressApp.delete(base + '/:tokenId', setMethodId('system.adminTokens.delete'),
    (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, { tokenId: req.params.tokenId }, 200));
}
