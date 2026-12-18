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
 * Routes of the rows of one core in the platform store (per-core keys),
 * served by that core only (another `:coreId` answers 409
 * `core-config-wrong-core`). Each route has its entry in
 * `systemRoutes/platformConfig.ts`; the /system gate authenticated the caller
 * first.
 *
 *   GET    /system/admin/core-config/:coreId          config:read
 *   GET    /system/admin/core-config/:coreId/history  config:read
 *   GET    /system/admin/core-config/:coreId/:key     config:read
 *   PUT    /system/admin/core-config/:coreId/:key     coreConfig:write, body { value, ifRev?, validateOnly?, clearSecrets? } (or ?validateOnly=true)
 *   DELETE /system/admin/core-config/:coreId/:key     coreConfig:write, query ?ifRev=&force=&clearSecrets=
 *   POST   /system/admin/core-config/:coreId/seed     coreConfig:write (step-up), body { keys }: copy this core's local values where no row exists
 *   GET    /system/admin/sso/:coreId/providers        config:read, this core's third-party sign-in providers (never a client secret)
 *   PUT    /system/admin/sso/:coreId/providers/:id    coreConfig:write + coreConfig:security (step-up), body { issuer, clientId, label?, clientSecret?, ifRev? }
 *   DELETE /system/admin/sso/:coreId/providers/:id    same, query ?ifRev=
 *
 * See methods/systemCoreConfig.ts for the checks of a write.
 */
export default function systemAdminCoreConfig (expressApp: Application, app: { systemAPI: { call: (...args: unknown[]) => unknown } }): void {
  const systemAPI = app.systemAPI;
  const base = Paths.System + '/admin/core-config/:coreId';

  function call (req: PryvRequest, res: Response, next: NextFunction, params: Record<string, unknown>) {
    res.set('Cache-Control', 'no-store');
    systemAPI.call(req.context, params, methodCallback(res, next, 200));
  }
  const body = (req: PryvRequest): Record<string, unknown> =>
    (req.body != null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

  expressApp.get(base, setMethodId('system.coreConfig.list'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { coreId: req.params.coreId });
  });
  // Before `/:key`: `history` is not a key.
  expressApp.get(base + '/history', setMethodId('system.coreConfig.history'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { coreId: req.params.coreId });
  });
  expressApp.get(base + '/:key', setMethodId('system.coreConfig.get'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { coreId: req.params.coreId, key: req.params.key });
  });
  // `validateOnly` as for the platform rows (routes/system-admin-config.ts): the query wins over the body.
  const validateOnlyOf = (req: PryvRequest): unknown => {
    const query = (req.query as Record<string, unknown> | undefined)?.validateOnly;
    return query !== undefined ? query : body(req).validateOnly;
  };
  const validateId = setMethodId('system.coreConfig.validate');
  expressApp.put(base + '/:key', contentType.json, setMethodId('system.coreConfig.set'), (req: PryvRequest, res: Response, next: NextFunction) => {
    const validateOnly = validateOnlyOf(req);
    if (validateOnly !== undefined && validateOnly !== false && validateOnly !== 'false') return validateId(req, res, next);
    next();
  }, (req: PryvRequest, res: Response, next: NextFunction) => {
    const validateOnly = validateOnlyOf(req);
    call(req, res, next, Object.assign({}, body(req), { coreId: req.params.coreId, key: req.params.key }, validateOnly === undefined ? {} : { validateOnly }));
  });
  expressApp.delete(base + '/:key', setMethodId('system.coreConfig.delete'), (req: PryvRequest, res: Response, next: NextFunction) => {
    const query = (req.query as Record<string, unknown> | undefined) ?? {};
    const params: Record<string, unknown> = { coreId: req.params.coreId, key: req.params.key };
    if (query.ifRev !== undefined) params.ifRev = query.ifRev;
    if (query.force !== undefined) params.force = query.force;
    if (query.clearSecrets !== undefined) params.clearSecrets = query.clearSecrets;
    call(req, res, next, params);
  });
  expressApp.post(base + '/seed', contentType.json, setMethodId('system.coreConfig.seed'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, Object.assign({}, body(req), { coreId: req.params.coreId }));
  });

  // The third-party sign-in providers of this core, one at a time (methods/systemSsoProviders.ts).
  const sso = Paths.System + '/admin/sso/:coreId/providers';
  expressApp.get(sso, setMethodId('system.ssoProviders.get'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { coreId: req.params.coreId });
  });
  expressApp.put(sso + '/:id', contentType.json, setMethodId('system.ssoProviders.set'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, Object.assign({}, body(req), { coreId: req.params.coreId, id: req.params.id }));
  });
  expressApp.delete(sso + '/:id', setMethodId('system.ssoProviders.delete'), (req: PryvRequest, res: Response, next: NextFunction) => {
    const query = (req.query as Record<string, unknown> | undefined) ?? {};
    const params: Record<string, unknown> = { coreId: req.params.coreId, id: req.params.id };
    if (query.ifRev !== undefined) params.ifRev = query.ifRev;
    call(req, res, next, params);
  });
}
