/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Request, Response, NextFunction } from 'express';
const require = createRequire(import.meta.url);
const express = require('express');
const middleware = require('middleware');
const Paths = require('./routes/Paths.ts');
const { getConfig } = require('@pryv/boiler');
const { usernameInHost, ROOT_ONLY_PATHS } = require('business/src/usernameSubdomains.ts');
const { platformRoutedLabels } = require('./platformLabels.ts');
const { configureTrustedProxies, expressTrustProxy } = require('middleware/src/clientIp.ts');
const { effectiveMaxSizeMb } = require('./middleware/uploads.ts');
const { isOAuthSurface, corsMiddleware: oauthCorsMiddleware } = require('oauth2/src/cors.ts');
const { isPortalCorsRequest } = require('middleware/src/adminAuth.ts');
// ------------------------------------------------------------ express app init
// Creates and returns an express application with a standard set of middleware.
// `logging` is handed to the request trace middleware.
//
async function expressAppInit (logging: { getLogger: (name: string) => unknown }) {
  const config = await getConfig();
  const app = express(); // register common middleware
  // Client addresses (audit source.ip, req.ip) honour X-Forwarded-For only from
  // http.trustedProxies.
  configureTrustedProxies(config.get('http:trustedProxies'));
  app.set('trust proxy', expressTrustProxy);
  app.set('query parser', middleware.queryParser);
  // The OAuth surface answers CORS with its own policy (any origin, no
  // credentials), preflight included. A /system call with an Origin that is
  // not authenticated by the admin key (a portal call) gets CORS from the
  // /system gate, for the platform's portal origins only.
  const commonHeadersMiddleware = await middleware.commonHeaders({
    ownCors: (req: Request) => isOAuthSurface(req.path) || isPortalCorsRequest(config, req)
  });
  const requestTraceMiddleware = middleware.requestTrace(app, logging);
  // register common middleware
  app.disable('x-powered-by');
  // First in the chain so every answer carries it, including the errors raised
  // by the body parsers below and the HTML page of the OAuth2 routes.
  app.use(middleware.noSniff);
  // Install middleware to hoist the username into the request path.
  //
  // Installed in front of 'requestTraceMiddleware', so logged paths show the
  // username.
  //
  // The OAuth 2 endpoints, the discovery documents, the third-party sign-in
  // routes and the account creation and deletion routes are root-only too
  // (ROOT_ONLY_PATHS): served on every host the core answers, the issuer host
  // included, whatever its first label.
  const ignorePaths = Object.values(Paths)
    .filter((e) => typeof e === 'string')
    .filter((e) => e.indexOf(Paths.Params.Username) < 0)
    .concat(ROOT_ONLY_PATHS);
  if (usernameInHost(config)) {
    // Keep the core's own subdomain and the distribution-reserved service
    // subdomains out of the username-rewriter. Without this, e.g.
    // `access.pryv.me/service/info` (6 chars, matches username regex) gets
    // rewritten to `/access/service/info` and falls through to the username
    // router. reg/access/mfa are the distribution's reserved names (see
    // DnsServer.RESERVED_SERVICE_NAMES); operator-owned staticEntries names
    // (sw, mail, etc.) and hosted-site names (answered before express) are
    // harvested from config too. The HFS worker uses the same list.
    // On top of it, every name the embedded DNS answers itself, so no request
    // on it reaches an account (core ids, static entries and runtime DNS
    // records of the whole platform, hosted sites of every core, the issuer
    // labels): the platform keeps them in memory, refreshed periodically and
    // after a local /reg/records change, so a record added at runtime is
    // skipped like a static entry. The singleton answers from empty sets until
    // it is initialised (later in the boot), i.e. the static list alone. The
    // same predicate keeps per-user OAuth audiences off these names.
    const isIgnoredSubdomain: (label: string) => boolean = platformRoutedLabels(config);

    // When Host matches a reserved service subdomain (reg/access/mfa), the
    // client-facing URL is rootless, e.g. `reg.pryv.me/perki/server` or
    // `access.pryv.me/access/`. Internally all the handlers live under
    // `/reg/*`, so prepend `/reg` before route matching. Idempotent for
    // clients that still send the `/reg/` prefix. Required for v1-style
    // URL shapes: without this middleware the flows break (/service/info
    // URLs strip /reg/ but no route exists at root to serve them).
    app.use(function regSubdomainPathMap (req: Request, res: Response, next: NextFunction) {
      if (!req.headers.host) return next();
      const firstChunk = req.headers.host.split('.')[0].toLowerCase();
      if (firstChunk === 'reg' || firstChunk === 'access' || firstChunk === 'mfa') {
        if (!req.url.startsWith('/reg/') && req.url !== '/reg') {
          req.url = '/reg' + req.url;
        }
      }
      next();
    });

    app.use(middleware.subdomainToPath(ignorePaths, isIgnoredSubdomain));
  }
  app.use(requestTraceMiddleware);
  // Before the body parsers: the answers to their errors (malformed or
  // oversized body) carry the CORS, Vary and cache headers too.
  app.use(commonHeadersMiddleware);
  // The OAuth surface's own CORS, before the body parsers as well: the answers
  // to their errors there carry that policy (the routes mount it too).
  app.use(function oauthSurfaceCors (req: Request, res: Response, next: NextFunction) {
    if (isOAuthSurface(req.path)) return oauthCorsMiddleware(req, res, next);
    next();
  });
  // A query string beyond the parser's limits is refused here (400), with the
  // CORS headers above.
  app.use(middleware.refuseInvalidQuery);
  // Parse JSON bodies (same size default as multipart uploads when the
  // setting is absent). Built at the first request, once the worker has
  // loaded the platform configuration (the app is built before): a value of
  // `uploads.maxSizeMb` held in the platform store applies from the next
  // restart of the workers, as the attachment parser's does.
  let jsonParser: ((req: Request, res: Response, next: NextFunction) => void) | null = null;
  app.use(function jsonBody (req: Request, res: Response, next: NextFunction) {
    const parser = jsonParser ?? (jsonParser = express.json({ limit: effectiveMaxSizeMb(config.get('uploads:maxSizeMb')) + 'mb' }));
    parser(req, res, next);
  });
  // This object will contain key-value pairs, where the value can be a string
  // or array (when extended is false), or any type (when extended is true).
  app.use(express.urlencoded({
    extended: false
  }));
  app.use(middleware.override);
  return app;
}
export default expressAppInit;
export { expressAppInit };
