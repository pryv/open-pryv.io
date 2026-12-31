/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { Request, Response, NextFunction } from 'express';
import { factory as errors } from 'errors';
import { loneSurrogates } from 'utils';

/**
 * For routes that do not go through the API call dispatcher (which checks
 * every method call's parameters itself): refuses a parsed body (JSON, or
 * urlencoded) or a query holding a lone UTF-16 surrogate or a NUL character,
 * in a value or a key, or nested more than 64 levels deep, with 400
 * invalid-parameters-format. See
 * `utils/src/loneSurrogates.ts`.
 */
function refuseLoneSurrogates (req: Request, _res: Response, next: NextFunction): void {
  const refusal = loneSurrogateRefusal(req);
  if (refusal != null) return next(refusal);
  next();
}

/**
 * The 400 a request's body or query is refused with, or null: for a handler
 * that answers its own authentication or existence checks first.
 */
function loneSurrogateRefusal (req: Request): Error | null {
  const message = loneSurrogates.inputRefusalMessage(req.body) ?? loneSurrogates.inputRefusalMessage(req.query);
  return message == null ? null : errors.invalidParametersFormat(message);
}

export default refuseLoneSurrogates;
export { refuseLoneSurrogates, loneSurrogateRefusal };
