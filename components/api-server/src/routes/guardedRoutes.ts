/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { Application as ExpressApp, RequestHandler } from 'express';

const ROUTE_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'all']);

/**
 * `expressApp` as seen by a route module whose routes answer without the API
 * call dispatcher: every route it registers runs `guard` first. Anything else
 * (settings, `use`) reaches the app unchanged; `get(name)` with no handler
 * stays the settings read. A route the module registers another way
 * (`route()`, `use()`, an `express.Router`) does NOT get `guard`: such a
 * module must add it itself.
 */
function withRouteGuard (expressApp: ExpressApp, guard: RequestHandler): ExpressApp {
  return new Proxy(expressApp, {
    get (target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || !ROUTE_METHODS.has(prop) || typeof value !== 'function') return value;
      const register = value as (...args: unknown[]) => unknown;
      return function (path: unknown, ...handlers: unknown[]): unknown {
        if (handlers.length === 0) return register.call(target, path);
        register.call(target, path, guard, ...handlers);
        return receiver;
      };
    }
  });
}

export { withRouteGuard };
