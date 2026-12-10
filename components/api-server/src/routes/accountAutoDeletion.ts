/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account auto-deletion setting (per-user routes: mounted with the other
 * account routes).
 */

import type { AppLike, PryvRequest } from './_types.ts';
import type { Response, NextFunction, Application as ExpressApp } from 'express';
import { loadAccess, setMethodId } from 'middleware';
import methodCallback from './methodCallback.ts';
import { Account } from './Paths.ts';

export default function (expressApp: ExpressApp, app: AppLike): void {
  const api = app.api;
  const loadAccessMiddleware = loadAccess(app.storageLayer);
  const path = Account + '/auto-deletion';

  expressApp.get(path, setMethodId('account.getAutoDeletion'), loadAccessMiddleware, function (req: PryvRequest, res: Response, next: NextFunction) {
    api.call(req.context, req.query, methodCallback(res, next, 200));
  });
  expressApp.put(path, setMethodId('account.setAutoDeletion'), loadAccessMiddleware, function (req: PryvRequest, res: Response, next: NextFunction) {
    api.call(req.context, req.body, methodCallback(res, next, 200));
  });
  // The holder lifts the suspension of the account (allowed while suspended).
  expressApp.post(path + '/reactivate', setMethodId('account.reactivate'), loadAccessMiddleware, function (req: PryvRequest, res: Response, next: NextFunction) {
    api.call(req.context, req.body, methodCallback(res, next, 200));
  });
  // Public: the token in the body (from the link mailed to the beneficiary)
  // is the credential. No access-token middleware, as for verify-email.
  expressApp.post(path + '/transfer-claim', setMethodId('account.transferClaim'), function (req: PryvRequest, res: Response, next: NextFunction) {
    const params = req.body;
    params.origin = req.headers.origin;
    api.call(req.context, params, methodCallback(res, next, 200));
  });
  expressApp.post(path + '/transfer-decline', setMethodId('account.transferDecline'), function (req: PryvRequest, res: Response, next: NextFunction) {
    const params = req.body;
    params.origin = req.headers.origin;
    api.call(req.context, params, methodCallback(res, next, 200));
  });
}
