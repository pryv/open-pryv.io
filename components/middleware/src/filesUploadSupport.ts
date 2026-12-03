/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Request, Response, NextFunction } from 'express';
const require = createRequire(import.meta.url);

const errors = require('errors').factory;
/**
 * Unwraps the body of a multipart request already parsed by multer: the files
 * are elsewhere (`req.files`), the non-file parts are string fields of
 * `req.body`. At most one such part is accepted, and it must hold JSON:
 * `req.body` is replaced by its parsed value. More than one part, or a part
 * that is not JSON, is refused as an invalid request structure.
 *
 * @example
 *    { event: '{"foo":"bar"}' }
 *
 *    // is turned into
 *
 *    { foo: 'bar' }
 */
function validateFileUpload (req: Request, res: Response, next: NextFunction) {
  const body = req.body;
  if (req.is('multipart/form-data') &&
        body != null &&
        typeof body === 'object') {
    const bodyKeys = Object.keys(body);
    if (bodyKeys.length > 1) {
      return next(errors.invalidRequestStructure("In multipart requests, we don't expect more than one non-file part."));
    }
    if (bodyKeys.length === 0) {
      return next();
    }
    // assert: bodyKeys.length === 1
    // The only content that is not a file MUST be JSON.
    try {
      const key = bodyKeys[0];
      const contents = body[key];
      if (typeof contents !== 'string') {
        throw new Error('JSON body must be a string.');
      }
      req.body = JSON.parse(contents);
    } catch (error) {
      return next(errors.invalidRequestStructure('In multipart requests, we expect the non-file part to be valid JSON.'));
    }
  }
  return next();
}
export default validateFileUpload;
