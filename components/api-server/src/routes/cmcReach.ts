/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Relationship reach (per-user routes): the roster, the roster ids of one
 * relationship and the reach access of the requesting account.
 */

import type { AppLike, PryvRequest } from './_types.ts';
import type { Response, NextFunction, Application as ExpressApp } from 'express';
import { loadAccess, setMethodId } from 'middleware';
import methodCallback from './methodCallback.ts';
import { CmcReach } from './Paths.ts';

/**
 * The method parameters of a GET route: the query string without `auth` (the
 * access token, already read by loadAccess), which the methods' schemas
 * refuse as an unknown parameter.
 */
function queryParams (req: PryvRequest): Record<string, unknown> {
  const params: Record<string, unknown> = { ...req.query };
  delete params.auth;
  return params;
}

export default function (expressApp: ExpressApp, app: AppLike): void {
  const api = app.api;
  const loadAccessMiddleware = loadAccess(app.storageLayer);

  expressApp.get(CmcReach + '/roster', setMethodId('cmc.reachRoster'), loadAccessMiddleware, function (req: PryvRequest, res: Response, next: NextFunction) {
    api.call(req.context, queryParams(req), methodCallback(res, next, 200));
  });
  expressApp.get(CmcReach + '/id', setMethodId('cmc.reachId'), loadAccessMiddleware, function (req: PryvRequest, res: Response, next: NextFunction) {
    api.call(req.context, queryParams(req), methodCallback(res, next, 200));
  });
  expressApp.post(CmcReach + '/access', setMethodId('cmc.reachAccess'), loadAccessMiddleware, function (req: PryvRequest, res: Response, next: NextFunction) {
    api.call(req.context, req.body, methodCallback(res, next, 200));
  });
}
