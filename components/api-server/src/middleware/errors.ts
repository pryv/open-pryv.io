/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Request, Response, NextFunction } from 'express';
import type { Logger } from '@pryv/boiler';
const require = createRequire(import.meta.url);
const errors = require('errors');
const errorsFactory = errors.factory;
const APIError = errors.APIError;
const errorHandling = errors.errorHandling;
const commonMeta = require('../methods/helpers/setCommonMeta.ts');
const { getConfigSync } = require('@pryv/boiler');
const { isCapacityRefusal } = require('utils').concurrencyLimit;
const { isPlatformNoAnswer } = require('storages/interfaces/platformStorage/noAnswer.ts');

export default produceHandleErrorMiddleware;
export { produceHandleErrorMiddleware, isAdministrationPath };
(async () => {
  await commonMeta.loadSettings();
})();

/**
 * The administration routes: `/system/*` and `/reg/admin/*` (`/admin/*`
 * behind the register host).
 */
const ADMINISTRATION_PATH_RE = /^(?:\/system\/|(?:\/reg)?\/admin\/)/i;

function isAdministrationPath (url: string | undefined): boolean {
  return typeof url === 'string' && ADMINISTRATION_PATH_RE.test(url);
}

/**
 * Error route handling.
 */
function produceHandleErrorMiddleware (logging: { getLogger: (name: string) => Logger }) {
  const logger = logging.getLogger('error-middleware');
  const config = getConfigSync();
  const isAuditActive = config.get('audit:active');
  let audit: { errorApiCall: (context: unknown, error: unknown) => Promise<unknown> } | undefined;
  if (isAuditActive) {
    audit = require('audit').default;
  }
  // NOTE next is not used, since the request is terminated on all errors.

  return async function handleError (error: Error & { status?: number; httpStatus?: number; code?: string }, req: Request & { context?: unknown }, res: Response, next: NextFunction) {
    if (!(error instanceof APIError) && error.status) {
      // it should be coming from Express' bodyParser: just wrap the error
      error = errorsFactory.invalidRequestStructure(error.message);
    } else if (!(error instanceof APIError) && (isCapacityRefusal(error) || errors.isStatementCancelled(error) || isPlatformNoAnswer(error))) {
      // A route outside the method chain hit the password-check ceiling, a
      // database statement it ran was stopped by the server's time limit, or
      // the platform database did not answer it (a leader change): 429 / 503.
      error = errorsFactory.unexpectedError(error);
    }
    if (req.context != null) {
      // context is not initialized in case of malformed JSON
      // An audit-store failure must not stop the error answer, nor reject
      // unhandled out of this async handler and take the worker down.
      try {
        // An administration route's target may still be getting its account
        // id: waited for a bounded time, then the record is final.
        const adminContext = req.context as { auditTargetPending?: Promise<void> };
        if (adminContext.auditTargetPending != null) await require('../methods/helpers/adminAudit.ts').settleAuditTarget(adminContext);
        if (isAuditActive) { await audit!.errorApiCall(req.context, error); }
      } catch (auditError) {
        logger.error('Failed to audit an API error', auditError);
      }
      // req.context.tracing.finishSpan('express1');
    }
    // Express ignores the promise this async handler returns: anything thrown
    // from here on (a logger fault, an error whose data cannot be serialized,
    // an invalid header value) would be an unhandled rejection that ends the
    // worker and leaves the client waiting. Answer a plain 500 instead.
    try {
      // An administration route's error can name the account it looked for: logged without it.
      // By path too, so a request the gate refused (no subject) is logged the same way.
      const adminRequest = (req as { adminSubject?: unknown }).adminSubject != null ||
        (req.context as { adminSubject?: unknown } | undefined)?.adminSubject != null ||
        isAdministrationPath(req.originalUrl) || isAdministrationPath(req.url);
      errorHandling.logError(error, req, logger, { adminRequest });
      // A streamed response can fail after its headers (and some body) are on the
      // wire. The status can no longer change, and writing one throws inside this
      // async handler, i.e. an unhandled rejection that takes the worker down,
      // while the client waits forever for the bytes its Content-Length promised.
      // The error is audited and logged above; cutting the connection is the only
      // honest answer left.
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy();
        return;
      }
      // Error-scoped response headers (e.g. WWW-Authenticate challenges
      // for auth-scheme failures) ride on the error object itself.
      const errorHeaders = (error as { httpHeaders?: Record<string, string> }).httpHeaders;
      if (errorHeaders != null) {
        for (const [name, value] of Object.entries(errorHeaders)) res.setHeader(name, value);
      }
      res
        .status(error.httpStatus || 500)
        .json(commonMeta.setCommonMeta({
          error: errorHandling.getPublicErrorData(error)
        }));
    } catch (answerError) {
      answerPlainServerError(res, answerError);
    }
  };

  function answerPlainServerError (res: Response, answerError: unknown) {
    try {
      logger.error('Could not answer an API error', answerError);
    } catch {
      // nothing left to report through
    }
    try {
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy();
        return;
      }
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: { id: errors.ErrorIds.UnexpectedError, message: 'Unexpected error' } }));
    } catch {
      res.destroy();
    }
  }
}
