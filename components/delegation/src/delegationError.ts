/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Account-delegation plugin — the error the plugin throws: a stable id (see
 * `errorIds.ts`), an HTTP status and optional data. The host converts it to
 * an API error.
 */

class DelegationError extends Error {
  id: string;
  httpStatus: number;
  data?: Record<string, unknown>;
  constructor (id: string, message: string, httpStatus: number, data?: Record<string, unknown>) {
    super(message);
    this.id = id;
    this.httpStatus = httpStatus;
    this.data = data;
  }
}

function delegationError (id: string, message: string, httpStatus: number, data?: Record<string, unknown>): DelegationError {
  return new DelegationError(id, message, httpStatus, data);
}

export { DelegationError, delegationError };
