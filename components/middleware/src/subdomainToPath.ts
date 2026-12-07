/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
const require = createRequire(import.meta.url);

const errors = require('errors').factory;
const { USERNAME_REGEXP_STR } = require('api-server/src/schema/helpers.ts');
/**
 * Middleware to translate the subdomain (i.e. username) in requests (if any) into the URL path,
 * e.g. path "/streams" on host ignace.pryv.io becomes "/ignace/streams".
 * Does not add the username again when it already is the first path segment
 * (compared without case, as a Host is case-insensitive).
 *
 * @param ignoredPaths Prefixes of the paths left as they are (e.g. `/reg`)
 * @param ignoredSubdomains Host first labels that are never usernames: a fixed
 *   list, or a predicate called with the lowercased label on each request (for
 *   names that change at runtime, e.g. DNS records added after boot)
 */
export default function (ignoredPaths: readonly string[], ignoredSubdomains?: readonly string[] | ((label: string) => boolean)): RequestHandler {
  // Labels compare lowercased in both forms (a Host is case-insensitive).
  const ignoredList = typeof ignoredSubdomains === 'function'
    ? []
    : (ignoredSubdomains || []).map((name) => name.toLowerCase());
  const isIgnoredSubdomain: (label: string) => boolean = typeof ignoredSubdomains === 'function'
    ? (label) => ignoredSubdomains(label.toLowerCase())
    : (label) => ignoredList.includes(label.toLowerCase());
  return function (req: Request, res: Response, next: NextFunction): void {
    if (isIgnoredPath(req.url)) {
      return next();
    }
    if (!req.headers.host) {
      return next(errors.missingHeader('Host'));
    }
    const hostChunks = req.headers.host.split('.');
    // For security reasons, don't allow inserting anything into path unless it
    // looks like a user name.
    const firstChunk = hostChunks[0];
    if (!looksLikeUsername(firstChunk)) { return next(); }
    // Skip labels that are never usernames (the core's own subdomain,
    // reserved service names, names the platform's DNS answers itself).
    if (isIgnoredSubdomain(firstChunk)) { return next(); }
    // Skip if it is already in the path.
    if (firstSegment(req.url).toLowerCase() === firstChunk.toLowerCase()) { return next(); }
    req.url = `/${firstChunk}${req.url}`;
    next();
  };
  function isIgnoredPath (url: string): boolean {
    return ignoredPaths.some(function (ignoredPath: string) {
      return url.startsWith(ignoredPath);
    });
  }
}
/** The first path segment of a request URL (`/a/b?c` gives `a`). */
function firstSegment (url: string): string {
  return /^\/([^/?]*)/.exec(url)?.[1] ?? '';
}
function looksLikeUsername (candidate: string): boolean {
  const reUsername = new RegExp(USERNAME_REGEXP_STR);
  const lowercasedUsername = candidate.toLowerCase(); // for retro-compatibility
  return reUsername.test(lowercasedUsername);
}
