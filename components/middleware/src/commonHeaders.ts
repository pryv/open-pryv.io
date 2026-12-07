/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
const require = createRequire(import.meta.url);

const { getAPIVersion } = require('middleware/src/project_version.ts');
/**
 * `ownCors`: true for a request whose route answers CORS with its own policy
 * (headers and preflight); this middleware then sets no CORS header and lets
 * an OPTIONS request through to the route. Default: none.
 */
export type CommonHeadersOptions = {
  ownCors?: (req: Request) => boolean;
};

// Middleware that, unless `ownCors` claims the request, adds the API-wide CORS
// headers and answers an OPTIONS request itself (200). Every request gets the
// `API-Version` header; the others go on with JSON answers marked
// `Cache-Control: no-store`.
export default async function (options: CommonHeadersOptions = {}): Promise<RequestHandler> {
  const version = await getAPIVersion();
  const ownCors = options.ownCors ?? (() => false);
  return function (req: Request, res: Response, next: NextFunction) {
    const apiCors = !ownCors(req);
    if (apiCors) {
      // allow cross-domain requests (CORS)
      res.header('Access-Control-Allow-Origin', req.headers.origin || '*');
      res.header('Access-Control-Allow-Methods', req.headers['access-control-request-method'] ||
              'POST, GET, PUT, DELETE, OPTIONS');
      res.header('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ||
              'Authorization, Content-Type');
      // Retry-After is not a CORS-safelisted response header: without it a
      // browser client cannot read the wait of a 429.
      res.header('Access-Control-Expose-Headers', 'API-Version, Retry-After');
      res.header('Access-Control-Max-Age', (60 * 60 * 24 * 365).toString());
      res.header('Access-Control-Allow-Credentials', 'true');
      // The CORS headers above echo the request: a shared cache must key its
      // copies on what they echo.
      res.vary('Origin');
      if (req.method === 'OPTIONS') {
        res.vary('Access-Control-Request-Method');
        res.vary('Access-Control-Request-Headers');
      }
    }
    // keep API version in HTTP headers for now
    res.header('API-Version', version);
    if (req.method === 'OPTIONS' && apiCors) {
      res.sendStatus(200);
      return;
    }
    noStoreForJson(res);
    next();
  };
}

/**
 * API answers in JSON are never stored by a cache (they are per account and
 * often carry tokens). Applied when the headers are sent, once the content
 * type is known; an answer that set its own Cache-Control keeps it.
 */
function noStoreForJson (res: Response): void {
  const writeHead = res.writeHead;
  res.writeHead = function (this: Response, ...args: unknown[]) {
    // writeHead(status, [statusMessage], [headers]): the headers given there
    // are applied on top of the ones already set.
    const passed = headerLookup(typeof args[1] === 'string' ? args[2] : args[1]);
    const cacheControl = passed('cache-control') ?? res.getHeader('Cache-Control');
    const contentType = passed('content-type') ?? res.getHeader('Content-Type');
    if (cacheControl == null && isJson(contentType)) {
      res.setHeader('Cache-Control', 'no-store');
    }
    return (writeHead as (...a: unknown[]) => Response).apply(this, args);
  } as Response['writeHead'];
}

/**
 * Case-insensitive reader over the headers argument of writeHead: an object,
 * a flat `[name, value, ...]` array or an array of `[name, value]` pairs.
 */
function headerLookup (headers: unknown): (name: string) => unknown {
  const found = new Map<string, unknown>();
  if (Array.isArray(headers)) {
    if (headers.every((h) => Array.isArray(h))) {
      for (const [name, value] of headers as unknown[][]) found.set(String(name).toLowerCase(), value);
    } else {
      for (let i = 0; i + 1 < headers.length; i += 2) found.set(String(headers[i]).toLowerCase(), headers[i + 1]);
    }
  } else if (headers != null && typeof headers === 'object') {
    for (const [name, value] of Object.entries(headers)) found.set(name.toLowerCase(), value);
  }
  return (name) => found.get(name);
}

function isJson (contentType: unknown): boolean {
  return typeof contentType === 'string' && /^application\/json\b/i.test(contentType);
}
