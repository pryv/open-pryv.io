/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const storage = require('storage');

const { getConfigUnsafe } = require('@pryv/boiler');
const config = getConfigUnsafe(true);

/**
 * Initial target of a `lazyProxy`. Any property read before init() runs returns
 * a function that throws, naming the mis-ordering.
 */
function makePreInitPlaceholder (label: string): any {
  return new Proxy({}, {
    get (_, prop: string) {
      return function () {
        throw new Error(
          `test-helpers dependencies.storage.${label}.${prop}() called ` +
          'before dependencies.init() resolved the StorageLayer'
        );
      };
    }
  });
}

/**
 * Stable proxy whose underlying target can be swapped by `setTarget`.
 * Method lookups + property reads always go through the current target.
 *
 * Rationale: a few test files capture
 * `require('test-helpers').dependencies.storage.user.<X>` at module-
 * load time and pass the captured reference into a Repository
 * constructor (e.g. `Webhook.test.js`), before the storage layer exists.
 * With the proxy the captured value is stable; init() replaces the
 * underlying target with the StorageLayer's one, and every later method
 * call from the captured reference reaches it.
 */
function lazyProxy (initial: any): { proxy: any, setTarget: (t: any) => void } {
  let target = initial;
  const proxy = new Proxy({}, {
    get (_, prop) {
      const val = target[prop];
      return typeof val === 'function' ? val.bind(target) : val;
    },
    set (_, prop, value) { target[prop] = value; return true; },
    has (_, prop) { return prop in target; },
    ownKeys () { return Reflect.ownKeys(target); },
    getOwnPropertyDescriptor (_, prop) { return Reflect.getOwnPropertyDescriptor(target, prop); },
  });
  return { proxy, setTarget (t: any) { target = t; } };
}

const accessesProxy = lazyProxy(makePreInitPlaceholder('user.accesses'));
const profileProxy = lazyProxy(makePreInitPlaceholder('user.profile'));
const webhooksProxy = lazyProxy(makePreInitPlaceholder('user.webhooks'));
const sessionsProxy = lazyProxy(makePreInitPlaceholder('sessions'));
const passwordResetRequestsProxy = lazyProxy(makePreInitPlaceholder('passwordResetRequests'));

/**
 * Test process dependencies.
 *
 * `storage.user.*` + `storage.sessions` + `storage.passwordResetRequests`
 * are exposed as proxies (see `lazyProxy`) so consumers that capture
 * them at module-load time still reach the post-init StorageLayer
 * target. `settings` is a copy of the configuration as of module load (the
 * api-server test helpers replace it with a live getter).
 */
/**
 * Run the pending migrations of the selected engines. An engine without the
 * migrations capability is left out by the runner; a migration that fails is a
 * failure of the run, never a test against a schema production does not have.
 */
async function runTestMigrations (
  createRunner: () => Promise<{ runAll: () => Promise<unknown> }> = require('storages/interfaces/migrations/index.ts').createMigrationRunner
): Promise<void> {
  const runner = await createRunner();
  await runner.runAll();
}

const dependencies = {
  settings: config.get(),
  storage: {
    get sessions () { return sessionsProxy.proxy; },
    get passwordResetRequests () { return passwordResetRequestsProxy.proxy; },
    user: {
      get accesses () { return accessesProxy.proxy; },
      get profile () { return profileProxy.proxy; },
      get webhooks () { return webhooksProxy.proxy; }
    }
  },
  /**
   * Points the storage proxies to the storage layer and runs the migrations.
   * Called by the `global.test.js` of components and by helpers-c.ts's
   * beforeAll wrapper, whichever runs first. Every call returns the same
   * promise, so it runs once per process.
   */
  init: (function () {
    let inFlight: Promise<void> | null = null;
    return async function () {
      if (inFlight) return inFlight;
      inFlight = (async () => {
        const storageLayer = await storage.getStorageLayer();
        accessesProxy.setTarget(storageLayer.accesses);
        profileProxy.setTarget(storageLayer.profile);
        webhooksProxy.setTarget(storageLayer.webhooks);
        sessionsProxy.setTarget(storageLayer.sessions);
        passwordResetRequestsProxy.setTarget(storageLayer.passwordResetRequests);
        // Production runs migrations in `bin/master.js` before forking
        // workers. The test harness calls `storages.init()` directly
        // without going through master, so we run the migration runner
        // ourselves to bring the test DB up to the same schema shape as a
        // deployed server (e.g. the `head_id`-aware unique-token index).
        await runTestMigrations();
      })();
      return inFlight;
    };
  })()
};
export default dependencies;
export { dependencies, runTestMigrations };
export const settings = dependencies.settings;
export const _storage = dependencies.storage;
export { _storage as storage };
export const init = dependencies.init.bind(dependencies);
