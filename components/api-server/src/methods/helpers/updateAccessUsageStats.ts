/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const errorHandling = require('errors').errorHandling;
const errors = require('errors').factory;
const string = require('./string.ts');
const timestamp = require('unix-timestamp');
const { getLogger, ready } = require('@pryv/boiler');
const { getStorageLayer } = require('storage');
type MwContext = {
  // `id` is absent on public / pre-authentication methods, which run
  // before any user is resolved: the storage layer needs it, so it is
  // optional here and checked at the call site.
  user?: { id?: string; username?: string };
  access?: { id: string };
  methodId?: string;
  disableAccessUsageStats?: boolean;
  accessUsageStats?: Record<string, number>;
  /** Set on a call a suspended account still answers: not use of the account. */
  allowedWhileSuspended?: string | null;
  /** Set once this call's usage is recorded: a second tracking step on the same call records nothing. */
  accessUsageRecorded?: boolean;
};
type MwNext = (err?: unknown) => void;
type StatsUpdate = { lastUsed: number; $inc: Record<string, number> };
type Middleware = (context: MwContext, params: unknown, result: unknown, next: MwNext) => void;

let singleton: Middleware | null = null;
export default async function getUpdateAccessUsageStats (): Promise<Middleware> {
  if (singleton != null) { return singleton; }
  const logger = getLogger('methods:trackingFunctions');
  const storageLayer = await getStorageLayer();
  const config = await ready();
  const userAccessesStorage = storageLayer.accesses;
  const isActive = !!config.get('accessTracking:isActive');
  singleton = updateAccessUsageStats;
  return singleton;
  function updateAccessUsageStats (context: MwContext, params: unknown, result: unknown, next: MwNext): void {
    // don't make callers wait on this to get their reply
    next();
    if (!isActive || context.disableAccessUsageStats) { return; } // callBatch will flush all stats at the end
    // A call a suspended account still answers (reading its schedule,
    // reactivating, a peer's notice) is not use of it: the sweep lifts a
    // suspension when the account was used since.
    if (context.allowedWhileSuspended != null) { return; }
    // A batch runs this step as its own last step, and the '*' tracking step
    // registered for every method runs it again: record a call once.
    if (context.accessUsageRecorded === true) { return; }
    // handle own errors not to mess with "concurrent" code (because of next() above)
    try {
      const access = context?.access;
      // A context can carry an access with NO resolved user: public /
      // pre-authentication methods (auth.cores, password-reset, …) get a
      // synthetic `access.id` from setAuditAccessId purely to label the
      // audit trail. There is no persisted access row to update for them,
      // and no user id to key it by: updating anyway made the storage
      // layer dereference an undefined user.
      const user = context?.user;
      if (access && user?.id != null) {
        context.accessUsageRecorded = true;
        const update: StatsUpdate = { lastUsed: timestamp.now(), $inc: {} };
        if (context.accessUsageStats == null) {
          // standard call
          const calledMethodKey = string.sanitizeFieldKey(context.methodId);
          update.$inc['calls.' + calledMethodKey] = 1;
        } else {
          // from batch calll
          for (const methodId of Object.keys(context.accessUsageStats)) {
            const calledMethodKey = string.sanitizeFieldKey(methodId);
            update.$inc['calls.' + calledMethodKey] =
                            context.accessUsageStats[methodId];
          }
        }
        userAccessesStorage.updateOne(user, { id: access.id }, update, function (err: unknown) {
          if (err) {
            errorHandling.logError(errors.unexpectedError(err), {
              url: user.username,
              method: 'updateAccessLastUsed',
              body: params
            }, logger);
          }
        });
      }
    } catch (err) {
      errorHandling.logError(errors.unexpectedError(err), {
        url: context?.user?.username,
        method: 'updateAccessLastUsed',
        body: params
      }, logger);
    }
  }
}
