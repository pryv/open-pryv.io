/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type {} from 'node:fs';
import type { Request, Response, NextFunction, RequestHandler } from 'express';

type PryvRequest = Request & { context?: { retrieveExpandedAccess: (sl: unknown) => Promise<void>; access?: { id: string } | null; failedAccessId?: string | null } };

// Returns a middleware function that loads the access into `req.context.access`.
// The access is loaded from the token previously extracted by the `initContext` middleware.
// Also, it adds the corresponding access id as a specific response header.
//
export default function loadAccess (storageLayer: unknown): RequestHandler {
  return async function (req: PryvRequest, res: Response, next: NextFunction) {
    try {
      await req.context!.retrieveExpandedAccess(storageLayer);
      // Add access id header
      setAccessIdHeader(req, res);
      next();
    } catch (err) {
      // Also set the header in case of error
      setAccessIdHeader(req, res);
      next(err);
    }
  } as RequestHandler;
}
/**
 * Sets the `Pryv-Access-Id` header of the response to the id of the request's
 * access, or of the refused one; no header when there is neither.
 */
function setAccessIdHeader (req: PryvRequest, res: Response): Response {
  if (req != null) {
    const requestCtx = req.context;
    // on a refused access, the id of the access that was presented
    const accessId = requestCtx?.access?.id ?? requestCtx?.failedAccessId;
    if (accessId != null) {
      res.header('Pryv-Access-Id', accessId);
    }
  }
  return res;
}
