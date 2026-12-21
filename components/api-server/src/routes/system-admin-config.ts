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
 * Platform-wide configuration routes (values held in the platform store).
 * Each route has its entry in `systemRoutes/platformConfig.ts`; the /system
 * gate authenticated the caller first.
 *
 *   GET    /system/admin/platform-config          config:read
 *   GET    /system/admin/platform-config/history  config:read
 *   GET    /system/admin/platform-config/:key     config:read
 *   PUT    /system/admin/platform-config/:key     config:write, body { value, ifRev?, validateOnly?, clearSecrets? } (or ?validateOnly=true)
 *   DELETE /system/admin/platform-config/:key     config:write, query ?ifRev=&force=&clearSecrets=
 *   POST   /system/admin/platform-config/seed     config:write (step-up), body { keys }: copy this core's local values where no row exists
 *   GET    /system/admin/core/restart-workers     cores:read, the state of this core's last workers restart
 *   POST   /system/admin/core/restart-workers     cores:write (step-up): replace this core's workers one at a time
 *   PUT    /system/admin/cores/:coreId/availability  cores:write and cores:availability (step-up), body { available }: open or close a core to new accounts
 *
 * A write of a key marked sensitive or stepUp needs a recent second factor;
 * a key of another capability than `config` needs `<capability>:write` too,
 * a key marked ownerOnly `config:security` (see methods/systemPlatformConfig.ts).
 */
export default function systemAdminConfig (expressApp: Application, app: { systemAPI: { call: (...args: unknown[]) => unknown } }): void {
  const systemAPI = app.systemAPI;
  const base = Paths.System + '/admin/platform-config';

  function call (req: PryvRequest, res: Response, next: NextFunction, params: Record<string, unknown>) {
    res.set('Cache-Control', 'no-store');
    systemAPI.call(req.context, params, methodCallback(res, next, 200));
  }
  const body = (req: PryvRequest): Record<string, unknown> =>
    (req.body != null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

  expressApp.get(base, setMethodId('system.platformConfig.list'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, {});
  });
  // Before `/:key`: `history` is not a key.
  expressApp.get(base + '/history', setMethodId('system.platformConfig.history'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, {});
  });
  expressApp.get(base + '/:key', setMethodId('system.platformConfig.get'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { key: req.params.key });
  });
  // `validateOnly: true` in the body (the form to use: a core that does not
  // know it refuses an unknown body parameter, where it would ignore an
  // unknown query parameter and write), or `?validateOnly=true` (the query
  // wins over the body). Any value but false is a dry run (a malformed one is
  // refused by the method), under a method id of its own (not audited).
  const validateOnlyOf = (req: PryvRequest): unknown => {
    const query = (req.query as Record<string, unknown> | undefined)?.validateOnly;
    return query !== undefined ? query : body(req).validateOnly;
  };
  const validateId = setMethodId('system.platformConfig.validate');
  expressApp.put(base + '/:key', contentType.json, setMethodId('system.platformConfig.set'), (req: PryvRequest, res: Response, next: NextFunction) => {
    const validateOnly = validateOnlyOf(req);
    if (validateOnly !== undefined && validateOnly !== false && validateOnly !== 'false') return validateId(req, res, next);
    next();
  }, (req: PryvRequest, res: Response, next: NextFunction) => {
    const validateOnly = validateOnlyOf(req);
    call(req, res, next, Object.assign({}, body(req), { key: req.params.key }, validateOnly === undefined ? {} : { validateOnly }));
  });
  expressApp.delete(base + '/:key', setMethodId('system.platformConfig.delete'), (req: PryvRequest, res: Response, next: NextFunction) => {
    const query = (req.query as Record<string, unknown> | undefined) ?? {};
    const params: Record<string, unknown> = { key: req.params.key };
    if (query.ifRev !== undefined) params.ifRev = query.ifRev;
    if (query.force !== undefined) params.force = query.force;
    if (query.clearSecrets !== undefined) params.clearSecrets = query.clearSecrets;
    call(req, res, next, params);
  });
  expressApp.post(base + '/seed', contentType.json, setMethodId('system.platformConfig.seed'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, Object.assign({}, body(req)));
  });

  const restart = Paths.System + '/admin/core/restart-workers';
  expressApp.get(restart, setMethodId('system.coreWorkers.get'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, {});
  });
  expressApp.post(restart, setMethodId('system.coreWorkers.restart'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, {});
  });

  expressApp.put(Paths.System + '/admin/cores/:coreId/availability', contentType.json, setMethodId('system.cores.setAvailability'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, Object.assign({}, body(req), { coreId: req.params.coreId }));
  });
}
