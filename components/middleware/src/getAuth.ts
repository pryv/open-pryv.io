/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { Request, Response, NextFunction } from 'express';

// Middleware that puts the request's credential in `req.headers.authorization`:
// the header itself (user name of a Basic one, bare token of a Bearer one), else
// the `auth` query parameter, else null. It never refuses the request.
export default (req: Request, res: Response, next: NextFunction) => {
  (req.headers as { authorization?: string | null }).authorization = getAuth(req);
  next();
};
function getAuth (req: Request): string | null {
  // Only a string is a credential: a header value that is not one, or a
  // bracketed query key (`?auth[x]=y` parses to an object), carries no token
  // at all. (Node keeps the first of repeated `Authorization` headers.)
  let authorizationHeader: unknown = req.header('authorization');
  if (authorizationHeader != null) {
    if (typeof authorizationHeader !== 'string') { return null; }
    const basic = authorizationHeader.split(' ');
    if (basic[0].toLowerCase() === 'basic' && basic[1]) {
      authorizationHeader = Buffer.from(basic[1], 'base64')
        .toString('ascii')
        .split(':')[0];
    } else if (basic[0].toLowerCase() === 'bearer' && basic[1]) {
      // RFC 6750 Bearer token: strip the scheme so the bare token reaches
      // parseAuth. Keep any trailing " CALLERID" for its TOKEN/CALLERID split.
      authorizationHeader = authorizationHeader.substring(basic[0].length + 1);
    }
    return authorizationHeader as string;
  }
  // assert: no authorization in header, let's check query:
  let authFromQuery: unknown = req.query.auth;
  if (Array.isArray(authFromQuery)) { authFromQuery = authFromQuery[0]; }
  if (typeof authFromQuery !== 'string') { return null; }
  return authFromQuery;
}
