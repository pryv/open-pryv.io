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
 * The OpenID Connect signing keys of the platform (methods/systemAdminOauthKeys.ts).
 * Each route has its entry in `systemRoutes/oauthSigningKeys.ts`; the /system
 * gate authenticated the caller first.
 *
 *   GET  /system/admin/oauth/signing-keys                                   config:read
 *   POST /system/admin/oauth/signing-keys/generate { force?, ifRev? }        config:write + config:security + oauthClients:write (step-up)
 *   POST /system/admin/oauth/signing-keys/promote  { kid, force?, ifRev? }   same
 *   POST /system/admin/oauth/signing-keys/retire   { kid, force?, ifRev? }   same
 *
 * `config:security` and `oauthClients:write` are asked by the method, from a
 * grant at scope platform; the route table asks `config:write`.
 */
export default function systemAdminOauthKeys (expressApp: Application, app: { systemAPI: { call: (...args: unknown[]) => unknown } }): void {
  const systemAPI = app.systemAPI;
  const base = Paths.System + '/admin/oauth/signing-keys';

  function call (req: PryvRequest, res: Response, next: NextFunction, params: Record<string, unknown>) {
    res.set('Cache-Control', 'no-store');
    systemAPI.call(req.context, params, methodCallback(res, next, 200));
  }
  const bodyOf = (req: PryvRequest): Record<string, unknown> =>
    (req.body != null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

  // An act may come without a body (generate); a body must be JSON.
  function jsonIfBody (req: PryvRequest, res: Response, next: NextFunction) {
    const length = Number(req.headers['content-length'] ?? 0);
    if (length > 0 || req.headers['transfer-encoding'] != null) return contentType.json(req, res, next);
    next();
  }

  expressApp.get(base, setMethodId('system.oauthSigningKeys.get'), (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, {}));
  for (const act of ['generate', 'promote', 'retire']) {
    expressApp.post(base + '/' + act, jsonIfBody, setMethodId('system.oauthSigningKeys.' + act),
      (req: PryvRequest, res: Response, next: NextFunction) => call(req, res, next, { ...bodyOf(req) }));
  }
}
