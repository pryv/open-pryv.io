/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { Request, Response, NextFunction } from 'express';
import qs from 'qs';
import { factory as errors } from 'errors';

/**
 * The most parameters a query string may carry. It also bounds arrays: a
 * repeated key (`streams=a&streams=b`) or a bracket key (`streams[]=a`) holds
 * at most as many values as the query has parameters, and an indexed key
 * (`a[5]=x`) takes an index below it, so no sparse array grows beyond it.
 */
const QUERY_PARAMETER_LIMIT = 1000;

// Where a refused query string keeps its error: a non-enumerable symbol key,
// invisible to the methods' parameters.
const QUERY_ERROR = Symbol('queryError');

/**
 * Express "extended" query parsing (bracket syntax: `a[]=1&a[]=2`, `a[b]=1`)
 * without `allowPrototypes`: Express 4 passes `allowPrototypes: true`, which
 * lets a query key shadow an `Object.prototype` property (`?hasOwnProperty=x`).
 * Install with `app.set('query parser', queryParser)`, and `refuseInvalidQuery`
 * as a middleware.
 *
 * qs caps arrays at 20 values by default, repeated keys included, and turns a
 * longer one into an object (an API array parameter such as `streams` is then
 * refused). Arrays are capped at the parameter limit instead, and a query
 * beyond either limit is refused with `invalid-request-structure` rather than
 * truncated or turned into an object.
 *
 * The parser does not throw: Express 4 runs it before it sets up the request
 * and response, so an error raised there reaches the error middleware with a
 * bare response. A refused query parses to no parameter, with its error kept
 * for `refuseInvalidQuery`.
 */
export default function queryParser (str: string): Record<string, unknown> {
  try {
    return qs.parse(str, {
      allowPrototypes: false,
      parameterLimit: QUERY_PARAMETER_LIMIT,
      arrayLimit: QUERY_PARAMETER_LIMIT,
      throwOnLimitExceeded: true
    });
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    const refused: Record<string, unknown> = {};
    Object.defineProperty(refused, QUERY_ERROR, {
      value: errors.invalidRequestStructure('Invalid query string: ' + err.message)
    });
    return refused;
  }
}

/**
 * The error of a query string the parser refused, if any.
 */
function queryErrorOf (query: unknown): Error | undefined {
  if (query == null || typeof query !== 'object') return undefined;
  return (query as { [QUERY_ERROR]?: Error })[QUERY_ERROR];
}

/**
 * Answers `invalid-request-structure` when the query string was refused by
 * `queryParser`. Install it before any route or middleware that reads
 * `req.query`.
 */
function refuseInvalidQuery (req: Request, res: Response, next: NextFunction) {
  const error = queryErrorOf(req.query);
  if (error != null) return next(error);
  next();
}

export { QUERY_PARAMETER_LIMIT, queryErrorOf, refuseInvalidQuery };
