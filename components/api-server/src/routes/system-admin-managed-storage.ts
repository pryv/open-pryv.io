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
import { setMethodId } from 'middleware';

/**
 * Managed-store routes (platform-controlled per-account streams and events).
 * Each route has its entry in `systemRoutes/managedStorage.ts`; the /system
 * gate authenticated the caller first. Methods in
 * `methods/systemManagedStorage.ts`.
 *
 *   GET    /system/admin/managed-storage/accounts/:username        managedStorage:read
 *   POST   /system/admin/managed-storage/accounts/:username/root   managedStorage:write (step-up)
 *   DELETE /system/admin/managed-storage/accounts/:username/root   managedStorage:write (step-up)
 *
 * Answers are never cached: the root answer carries a token.
 */
export default function systemAdminManagedStorage (expressApp: Application, app: { systemAPI: { call: (...args: unknown[]) => unknown } }): void {
  const systemAPI = app.systemAPI;
  const accounts = Paths.System + '/admin/managed-storage/accounts/:username';

  function call (req: PryvRequest, res: Response, next: NextFunction, params: Record<string, unknown>) {
    res.set('Cache-Control', 'no-store');
    systemAPI.call(req.context, params, methodCallback(res, next, 200));
  }

  expressApp.get(accounts, setMethodId('system.managedStorage.getAccount'),
    (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, { username: req.params.username }));
  expressApp.post(accounts + '/root', setMethodId('system.managedStorage.createRoot'),
    (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, { username: req.params.username }));
  expressApp.delete(accounts + '/root', setMethodId('system.managedStorage.deleteRoot'),
    (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, { username: req.params.username }));
}
