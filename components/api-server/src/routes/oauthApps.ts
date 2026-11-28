/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account routes of the developer space (per-user routes: mounted with the
 * other account routes). See methods/oauthApps.ts.
 *
 *   GET    /<username>/oauth-apps                              oauthApps.list
 *   POST   /<username>/oauth-apps                              oauthApps.create (201)
 *   GET    /<username>/oauth-apps/<clientId>                   oauthApps.get
 *   DELETE /<username>/oauth-apps/<clientId>                   oauthApps.delete
 *   POST   /<username>/oauth-apps/<clientId>/submit            oauthApps.submit
 *   POST   /<username>/oauth-apps/<clientId>/withdraw          oauthApps.withdraw
 *   POST   /<username>/oauth-apps/<clientId>/rotate-secret     oauthApps.rotateSecret
 *   PUT    /<username>/oauth-apps/<clientId>/testers           oauthApps.setTesters
 *   GET    /<username>/oauth-publisher                         oauthPublisher.get
 *   POST   /<username>/oauth-publisher/request                 oauthPublisher.request
 */

import type { AppLike, PryvRequest } from './_types.ts';
import type { Response, NextFunction, Application as ExpressApp } from 'express';
import { loadAccess, setMethodId } from 'middleware';
import methodCallback from './methodCallback.ts';
import { UserRoot } from './Paths.ts';

export default function (expressApp: ExpressApp, app: AppLike): void {
  const api = app.api;
  const loadAccessMiddleware = loadAccess(app.storageLayer);
  const apps = UserRoot + '/oauth-apps';
  const publisher = UserRoot + '/oauth-publisher';

  function route (methodId: string, status: number, params: (req: PryvRequest) => Record<string, unknown>) {
    return [setMethodId(methodId), loadAccessMiddleware, function (req: PryvRequest, res: Response, next: NextFunction) {
      api.call(req.context, params(req), methodCallback(res, next, status));
    }];
  }
  const body = (req: PryvRequest): Record<string, unknown> =>
    req.body != null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
  const withClient = (req: PryvRequest): Record<string, unknown> => ({ ...body(req), clientId: req.params.clientId });

  expressApp.get(apps, ...route('oauthApps.list', 200, () => ({})));
  expressApp.post(apps, ...route('oauthApps.create', 201, body));
  expressApp.get(apps + '/:clientId', ...route('oauthApps.get', 200, (req) => ({ clientId: req.params.clientId })));
  expressApp.delete(apps + '/:clientId', ...route('oauthApps.delete', 200, (req) => ({ clientId: req.params.clientId })));
  expressApp.post(apps + '/:clientId/submit', ...route('oauthApps.submit', 200, withClient));
  expressApp.post(apps + '/:clientId/withdraw', ...route('oauthApps.withdraw', 200, (req) => ({ clientId: req.params.clientId })));
  expressApp.post(apps + '/:clientId/rotate-secret', ...route('oauthApps.rotateSecret', 200, withClient));
  expressApp.put(apps + '/:clientId/testers', ...route('oauthApps.setTesters', 200, withClient));
  expressApp.get(publisher, ...route('oauthPublisher.get', 200, () => ({})));
  expressApp.post(publisher + '/request', ...route('oauthPublisher.request', 200, body));
}
