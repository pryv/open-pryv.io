/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { AppLike, PryvRequest } from '../_types.ts';
import type { Response, NextFunction, Application as ExpressApp } from 'express';
const require = createRequire(import.meta.url);
const path = require('path');
const methodCallback = require('../methodCallback.ts').default;
const regPath = require('../Paths.ts').Register;
const errors = require('errors').factory;
const { setMinimalMethodContext, setMethodId } = require('middleware');
const { getConfigSync } = require('@pryv/boiler');
const { REGISTRATION_FORWARD_HEADER, verifyRegistrationForward } = require('business/src/auth/registrationForward.ts');
const { registrationForwardVerifyKeys } = require('business/src/auth/peerSignature.ts');
const { countEmailLookup } = require('../reg/emailLookupBudget.ts');
const { parseAdminAuthorization } = require('middleware/src/adminAuth.ts');

/**
 * A setup session sent with a registration (`Authorization: SetupSession
 * <token>`): registration while the platform setup is pending (see
 * auth.register).
 */
function setSetupSession (req: PryvRequest): void {
  const credential = parseAdminAuthorization(req.headers.authorization);
  if (credential.kind === 'setup') (req.context as { setupSessionToken?: string }).setupSessionToken = credential.token;
}

/**
 * Registration routes (`POST /users` and the `/reg/*` registration helpers).
 */
export default function (expressApp: ExpressApp, app: AppLike) {
  const api = app.api;
  // POST /users: create a new user
  const registerHandler = function (req: PryvRequest, res: Response, next: NextFunction) {
    (req.context as { host?: string }).host = req.headers.host;
    setSetupSession(req);
    // Forwarded by another core: accepted only with a valid signature, which
    // also vouches for the client address the landing core saw.
    const forwardHeader = req.headers[REGISTRATION_FORWARD_HEADER];
    if (forwardHeader != null) {
      // Signed with cluster.peerKey when set, or with the admin key unless
      // cluster.peerAuth is signed-only.
      const forwardBody = JSON.stringify(req.body ?? {});
      let forward = null;
      for (const key of registrationForwardVerifyKeys(getConfigSync())) {
        forward = verifyRegistrationForward(forwardHeader, key, forwardBody);
        if (forward != null) break;
      }
      if (forward == null) return next(errors.forbidden('Invalid registration forward.'));
      const context = req.context as { registrationForwardedFrom?: string; registrationForwardClient?: string; source?: { ip?: string } };
      context.registrationForwardedFrom = forward.from;
      // The client address as signed ('' when the landing core knew none): the
      // peer of this request is the other core, never the client.
      context.registrationForwardClient = forward.client;
      if (context.source != null && forward.client !== '') context.source.ip = forward.client;
    }
    api.call(req.context, req.body, methodCallback(res, next, 201));
  };
  expressApp.post('/users', setMinimalMethodContext, setMethodId('auth.register'), registerHandler);
  // Alias at /reg/users for reserved-subdomain clients: when usernames are in
  // the host name, `expressApp.ts::regSubdomainPathMap` prepends `/reg` to
  // the path when Host is reg./access./mfa., so `POST reg.{domain}/users` arrives as
  // `POST /reg/users`. Without this alias it would fall through to the
  // `/:username/*` router and 404 as "Unknown user 'reg'".
  expressApp.post(path.join(regPath, '/users'), setMinimalMethodContext, setMethodId('auth.register'), registerHandler);
  // The email lookups share one per-address budget (see emailLookupBudget.ts).
  expressApp.get(path.join(regPath, '/:email/check_email'), setMinimalMethodContext, setMethodId('auth.emailCheck'), countEmailLookup(), (req: PryvRequest, res: Response, next: NextFunction) => {
    api.call(req.context, req.params, methodCallback(res, next, 200));
  });
  // Registration email challenge (public, inert unless the gate is on).
  expressApp.post(path.join(regPath, '/email-challenge'), setMinimalMethodContext, setMethodId('auth.emailChallenge'), (req: PryvRequest, res: Response, next: NextFunction) => {
    api.call(req.context, req.body, methodCallback(res, next, 200));
  });
  expressApp.post(path.join(regPath, '/email-challenge/verify'), setMinimalMethodContext, setMethodId('auth.emailChallengeVerify'), (req: PryvRequest, res: Response, next: NextFunction) => {
    api.call(req.context, req.body, methodCallback(res, next, 200));
  });
  expressApp.post(path.join(regPath, '/user'), setMinimalMethodContext, setMethodId('auth.register'), function (req: PryvRequest, res: Response, next: NextFunction) {
    (req.context as { host?: string }).host = req.headers.host;
    setSetupSession(req);
    if (req.body) { req.body.appId = req.body.appid; }
    api.call(req.context, req.body, methodCallback(res, next, 201));
  });
  expressApp.get(path.join(regPath, '/:username/check_username'), setMinimalMethodContext, setMethodId('auth.usernameCheck'), (req: PryvRequest, res: Response, next: NextFunction) => {
    api.call(req.context, req.params, methodCallback(res, next, 200));
  });
  expressApp.post(path.join(regPath, '/username/check'), (_req: PryvRequest, _res: Response, next: NextFunction) => {
    next(errors.goneResource());
  });
  expressApp.post(path.join(regPath, '/email/check'), (_req: PryvRequest, _res: Response, next: NextFunction) => {
    next(errors.goneResource());
  });

  // Core discovery: find which core hosts a given user.
  // A lookup by email counts in the email-lookup budget; one by username does not.
  expressApp.get(path.join(regPath, '/cores'), setMinimalMethodContext, setMethodId('auth.cores'),
    countEmailLookup((req: PryvRequest) => req.query?.email != null), (req: PryvRequest, res: Response, next: NextFunction) => {
      api.call(req.context, req.query, methodCallback(res, next, 200));
    });

  // Hostings: available cores.
  expressApp.get(path.join(regPath, '/hostings'), setMinimalMethodContext, setMethodId('auth.hostings'), (req: PryvRequest, res: Response, next: NextFunction) => {
    api.call(req.context, {}, methodCallback(res, next, 200));
  });
}
