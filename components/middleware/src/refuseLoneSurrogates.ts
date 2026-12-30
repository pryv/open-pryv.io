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
 * every method call's parameters itself): refuses a JSON body or a query
 * holding a lone UTF-16 surrogate, in a value or a key at any depth, with
 * 400 invalid-parameters-format. See `utils/src/loneSurrogates.ts`.
 */
function refuseLoneSurrogates (req: Request, _res: Response, next: NextFunction): void {
  const path = loneSurrogatePathOf(req);
  if (path != null) return next(errors.invalidParametersFormat(loneSurrogates.loneSurrogateMessage(path)));
  next();
}

/** Where the request's body or query holds a lone surrogate, or null. */
function loneSurrogatePathOf (req: Request): string | null {
  return loneSurrogates.loneSurrogatePath(req.body) ?? loneSurrogates.loneSurrogatePath(req.query);
}

export default refuseLoneSurrogates;
export { refuseLoneSurrogates, loneSurrogatePathOf };
