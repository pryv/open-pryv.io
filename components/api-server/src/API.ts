/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { ResultOutcome } from './Result.ts';
const require = createRequire(import.meta.url);
const APIError = require('errors').APIError;
const errors = require('errors').factory;
const Result = require('./Result.ts').default;
const { getConfigSync, getLogger } = require('@pryv/boiler');
const observability = require('business/src/observability/index.ts');
const { readCallLimits, acquireCallSlot, callParamsProblem } = require('./callLimits.ts');

const logger = getLogger('api');

type AuditModule = { default?: { validApiCall (ctx: unknown, result: unknown): Promise<void> }; validApiCall? (ctx: unknown, result: unknown): Promise<void> } & { validApiCall (ctx: unknown, result: unknown): Promise<void>; errorApiCall (ctx: unknown, error: unknown): Promise<void> };
type MethodContext = { methodId: string; tracing: { startSpan (n: string, tags?: Record<string, unknown>, parent?: string): void; finishSpan (n: string): void; setError (n: string, err: unknown): void }; username?: string; user?: { id?: string | null }; access?: { id?: string | null } | null; genericDispatch?: string; resultArrayLimit?: number; [k: string]: unknown };

let audit: AuditModule, throwIfMethodIsNotDeclared: (id: string) => void, isAuditActive: boolean;

// When a streamed result is drained into an object instead of streamed
// (`Result.toObject`, e.g. batch calls and socket.io), the most items one array may
// hold before the call fails with too-many-results.
const RESULT_TO_OBJECT_MAX_ARRAY_SIZE = 100000;

// The string used as wildcard for method id filters. Must be 1-character long.
const WILDCARD = '*';

/** The error a settled result is counted with, if any. */
function outcomeError (outcome: ResultOutcome): unknown {
  if (outcome.status === 'success') return undefined;
  if (outcome.status === 'aborted') return errors.clientClosedRequest();
  return outcome.error instanceof APIError ? outcome.error : errors.unexpectedError(outcome.error);
}

// Result is imported as a value (require().default); MethodContext
// was a JSDoc-only namespaced reference. `any` for both at the type level:
// the registry holds heterogeneous middleware whose param types vary per
// method chain (contravariance makes a common signature impossible).
/* eslint-disable @typescript-eslint/no-explicit-any -- heterogeneous middleware registry (see above) */
type ApiCallback = (err?: Error | null, result?: any | null) => unknown;
type ApiFunction = string | ((context: any, params: any, result: any, next: ApiCallback) => unknown);
/* eslint-enable @typescript-eslint/no-explicit-any */
type Filter = {
  idFilter: string;
  fns: Array<ApiFunction>;
};

/**
 * Maps each API method's implementation as a chain of functions (akin to
 * middleware) to its id. Handles method calls coming from HTTP or web sockets.
 */
class API {
  /**
   * Each key is a method id, each value is the array of functions implementing it.
   */
  map;

  filters: Filter[];

  constructor () {
    this.map = new Map();
    this.filters = [];
    const config = getConfigSync();
    isAuditActive = config.get('audit:active') as boolean;
    if (isAuditActive) {
      audit = require('audit').default;
      throwIfMethodIsNotDeclared =
      require('audit/src/ApiMethods.ts').throwIfMethodIsNotDeclared;
    }
  }

  // -------------------------------------------------------------- registration

  /**
   * Registers the given function(s) or other registered method(s) with the
   * given method id. The given function(s) will be appended, in order, to the
   * list of previously registered functions. A list of functions registered
   * under a method id can be inserted by using its method id as argument.
   *
   * The method id can end with a '*' wildcard, in which case the function(s)
   * will apply to all method ids that match.
   *
   * Example use:
   *
   * - `api.register('resources.*', commonFn)`
   * - `api.register('resources.get', fn1, fn2, ...)`
   * - `api.register('events.start', fn1, 'events.create', ...)`
   *
   */
  register (id: string, ...fns: ApiFunction[]) {
    if (isAuditActive) { throwIfMethodIsNotDeclared(id); }

    const methodMap = this.map;
    const wildcardAt = id.indexOf(WILDCARD);

    // Is this a full method id, without wildcards?
    if (wildcardAt === -1) {
      // Do we need to initialize this method id?
      // if (! methodMap.has(id)) {
      const methodFns: ApiFunction[] = [];
      methodMap.set(id, methodFns);

      // prepend with matching filters registered earlier, if any
      this.applyMatchingFilters(id);
      // }

      // assert: methodMap.has(id)
      const idMethodFns = methodMap.get(id);
      if (idMethodFns == null) { throw new Error('AF: methodMap must contain id at this point.'); }

      // append registered functions
      for (const fn of fns) {
        // Syntax allows strings in the function list, which means that the
        // implementation from that method needs to be copied over.
        //
        if (typeof fn !== 'function') {
          // If this is not a function, it MUST be a string.

          if (typeof fn !== 'string') { throw new Error('AF: backrefs must be in string form.'); }

          const backrefId = fn;
          if (!methodMap.has(backrefId)) { throw new Error('Trying to use undefined API method as shortcut.'); }

          const backrefMethods = methodMap.get(backrefId);
          if (backrefMethods == null) { throw new Error('AF: must have method list here'); }

          idMethodFns.push(...backrefMethods);
        } else {
          idMethodFns.push(fn);
        }
      }
    } else {
      // assert: wildcardAt >= 0
      if (wildcardAt !== id.length - 1) { throw new Error('Wildcard is only allowed as suffix.'); }

      const filter = {
        idFilter: id,
        fns
      };
      this.applyToMatchingIds(filter);

      // save filter for applying to methods registered later
      this.filters.push(filter);
    }
  }

  /**
   * Searches for filters that match `id` and applies them.
   *
   */
  applyMatchingFilters (id: string) {
    const filters = this.filters;

    for (const filter of filters) {
      this.applyIfMatches(filter, id);
    }
  }

  /**
   * Searches for existing methods that are matched by this filter.
   *
   */
  applyToMatchingIds (filter: Filter) {
    const methodMap = this.map;

    for (const id of methodMap.keys()) {
      this.applyIfMatches(filter, id);
    }
  }

  /**
   * If `filter` matches/applies to `id`, appends the filter functions to the
   * list of functions of `id`.
   *
   */
  applyIfMatches (filter: Filter, id: string) {
    if (matches(filter.idFilter, id)) {
      const methodMap = this.map;
      const methodList = methodMap.get(id);
      if (methodList == null) { throw new Error('AF: method list for this id must not be null.'); }
      methodList.push(...filter.fns);
    }
  }

  // ------------------------------------------------------------ handling calls

  call (context: MethodContext, params: unknown, callback: ApiCallback) {
    const methodId = context.methodId;
    const methodMap = this.map;
    const methodList = methodMap.get(methodId);

    if (methodList == null) { return callback(errors.invalidMethod(methodId), null); }

    // Per-call ceilings and input checks, for every transport (HTTP bodies and
    // query strings, multipart fields, socket.io): the shape limits and a lone
    // UTF-16 surrogate anywhere in the parameters. The calls of a batch run
    // inside the batch's own call, which already holds a slot and whose
    // parameters (theirs included) were already checked.
    let releaseSlot: () => void = () => {};
    if (context.genericDispatch !== 'batch') {
      const limits = readCallLimits(configValue);
      const paramsProblem = callParamsProblem(params, limits);
      if (paramsProblem != null) { return callback(errors.invalidParametersFormat(paramsProblem), null); }
      // Only authenticated calls count: the account of a call without an
      // access comes from the URL, so counting it would let anyone who knows a
      // username use up that account's budget. One access gets a smaller
      // budget than its account, so a shared token cannot lock the owner out.
      const userId = context.user?.id;
      const accessId = context.access?.id;
      if (userId != null && accessId != null) {
        const userSlot = acquireCallSlot('user:' + userId, limits.maxInflightPerUser);
        const accessSlot = userSlot == null ? null : acquireCallSlot('access:' + accessId, limits.maxInflightPerAccess);
        if (userSlot == null || accessSlot == null) {
          userSlot?.();
          return callback(errors.tooManyRequests('Too many calls of this account or access are in progress on this server. Please retry shortly.'), null);
        }
        releaseSlot = () => { userSlot(); accessSlot(); };
      }
    }

    // Telemetry choke point for the whole API: every call, from HTTP or
    // from a socket, passes here with its method id known and its outcome
    // decided in `finalize`. `methodId` is safe to emit because it is a
    // registered identifier from this process's own method map, and the
    // emitter re-checks it against that registry before sending.
    const startedAtMs = Date.now();

    const tracing = context.tracing;
    const apiSpanName = 'api:' + methodId;
    // No user-identifying tags on spans. The former `context.username != null ?
    // {} : { username: context.username }` was an inverted ternary that never
    // carried a real value, and must NOT be "fixed" by swapping the branches:
    // that would start leaking usernames into spans the moment a real tracer
    // replaces the DummyTracing no-op. The method id (already in the span name)
    // is the only safe request-scoped label, matching the observability
    // allow-list rule. Revisit deliberately if span attributes are ever revived.
    tracing.startSpan(apiSpanName);

    // A caller may lower the ceiling for this call (callBatch passes what is
    // left of its total budget), never raise it.
    const requestedLimit = context.resultArrayLimit;
    const arrayLimit = (typeof requestedLimit === 'number' && requestedLimit > 0)
      ? Math.min(requestedLimit, RESULT_TO_OBJECT_MAX_ARRAY_SIZE)
      : RESULT_TO_OBJECT_MAX_ARRAY_SIZE;
    const result = new Result({
      arrayLimit,
      tracing
    });

    let unanmedCount = 0;
    let i = 0;
    function runNextMethod (err?: unknown) {
      if (err != null) return finalize(err);
      if (i >= methodList.length) return finalize(null);
      const currentFn = methodList[i++];
      // -- Tracing by Function
      const fnName = 'fn:' + (currentFn.name || methodId + '.unamed' + unanmedCount++);
      tracing.startSpan(fnName, {}, apiSpanName);
      // The chain advances exactly once per function. A rejected promise is a
      // second way to fail, so both routes funnel through this guard: without
      // it, a function that calls next() and then rejects would advance twice.
      let advanced = false;
      const nextCloseSpan = function (err?: unknown) {
        if (advanced) return;
        advanced = true;
        if (err != null) tracing.setError(fnName, err);
        tracing.finishSpan(fnName);
        if (err != null) result.closeTracing(); // close open span for result that was left open
        runNextMethod(err);
      };
      try {
        const returned = currentFn(context, params, result, nextCloseSpan);
        // An async function that throws AFTER an await rejects rather than
        // throwing synchronously, so the catch below never sees it. Unobserved,
        // next() is never called and the request hangs forever with no response.
        if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
          Promise.resolve(returned).then(null, function (err: unknown) {
            if (advanced) {
              // The chain already moved on; surface the late failure rather than
              // dropping it, but do not advance a second time.
              logger.warn('API method ' + methodId + ' / ' + fnName +
                ' rejected after the chain advanced', err);
              return;
            }
            nextCloseSpan(err);
          });
        }
      } catch (err) {
        nextCloseSpan(err);
      }
    }
    function finalize (err: unknown) {
      if (err != null) {
        releaseSlot();
        // The method failed. Anything it already registered on the Result is
        // flowing and holding its resource, and no response will ever consume
        // it, so release it here rather than leave it suspended for good.
        try { result.release(); } catch (e) { logger.debug('failed to release result sources', e); }
        tracing.setError(apiSpanName, err);
        tracing.finishSpan(apiSpanName);
        const apiError = err instanceof APIError ? err : errors.unexpectedError(err);
        observability.recordApiCall(methodId, Date.now() - startedAtMs, apiError);
        return callback(apiError);
      }
      if (result.isStreamResult()) {
        // Nothing has been read yet: the store can still fail on its first
        // row, and the client can still leave. Count the call once it ends.
        // The call holds its database work until the stream is read: its slot
        // is given back then.
        result.onSettled(function (outcome: ResultOutcome) {
          releaseSlot();
          observability.recordApiCall(methodId, Date.now() - startedAtMs, outcomeError(outcome));
        });
      } else {
        releaseSlot();
        observability.recordApiCall(methodId, Date.now() - startedAtMs);
      }
      if (isAuditActive) {
        result.onEnd(async function (outcome: ResultOutcome) {
          if (outcome.status === 'aborted') {
            await audit.errorApiCall(context, errors.clientClosedRequest());
            return;
          }
          await audit.validApiCall(context, result);
        });
      }
      tracing.finishSpan(apiSpanName);
      callback(null, result);
    }
    runNextMethod();
  }

  // ------------------------------------------------------------- introspection

  /** True when `id` is a registered method id (wildcard filters are not). */
  has (id: string): boolean {
    return this.map.has(id);
  }

  getMethodKeys () {
    const methodMap = this.map;
    return Array.from(methodMap.keys());
  }
}

export default API;
export { API, RESULT_TO_OBJECT_MAX_ARRAY_SIZE };
/** A config value, or undefined while the config is not loaded (the defaults then apply). */
function configValue (key: string): unknown {
  try { return getConfigSync().get(key); } catch { return undefined; }
}
function matches (idFilter: string, id: string): boolean {
  // i.e. check whether the given id starts with the given filter without the
  // wildcard
  const filterWithoutWildcard = idFilter.slice(0, -1);
  return id.startsWith(filterWithoutWildcard);
}
