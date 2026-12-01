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
 * Managed-store routes (platform-controlled per-account streams and events).
 * Each route has its entry in `systemRoutes/managedStorage.ts`; the /system
 * gate authenticated the caller first. Methods in
 * `methods/systemManagedStorage.ts`.
 *
 *   GET    /system/admin/managed-storage/accounts/:username        managedStorage:read
 *   POST   /system/admin/managed-storage/accounts/:username/root   managedStorage:write (step-up)
 *   DELETE /system/admin/managed-storage/accounts/:username/root   managedStorage:write (step-up)
 *
 *   GET    /system/admin/managed-storage/retained                    managedStorage:read
 *   POST   /system/admin/managed-storage/retained/lookup             managedStorage:read
 *   GET    /system/admin/managed-storage/retained/:userId/streams    managedStorage:read
 *   GET    /system/admin/managed-storage/retained/:userId/events     managedStorage:read
 *   DELETE /system/admin/managed-storage/retained/:userId            managedStorage:delete (step-up)
 *
 * The lookup is a POST so that the id or name looked up stays out of URLs
 * and access logs. Answers are never cached: the root answer carries a
 * token, the retained reads carry the data.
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

  const retained = Paths.System + '/admin/managed-storage/retained';
  expressApp.get(retained, setMethodId('system.managedStorage.listRetained'),
    (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, Object.assign({}, req.query)));
  expressApp.post(retained + '/lookup', contentType.json, setMethodId('system.managedStorage.lookupRetained'),
    (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, Object.assign({}, req.body)));
  expressApp.get(retained + '/:userId/streams', setMethodId('system.managedStorage.getRetainedStreams'),
    (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, Object.assign({}, req.query, { userId: req.params.userId })));
  expressApp.get(retained + '/:userId/events', setMethodId('system.managedStorage.getRetainedEvents'),
    (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, Object.assign({}, req.query, { userId: req.params.userId })));
  expressApp.delete(retained + '/:userId', setMethodId('system.managedStorage.deleteRetained'),
    (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, { userId: req.params.userId }));
}
