/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { KvStore, ScopedConfig } from 'business/src/platformConfig/index.ts';
const require = createRequire(import.meta.url);
const { runPlatformConfigBoot } = require('business/src/platformConfig/boot.ts');
const { configureTrustedProxies } = require('middleware/src/clientIp.ts');
const { describePasswordCheckLimit } = require('business/src/auth/passwordCheckLimit.ts');
const { encryption, isRequestServingProcess } = require('utils');
const cache = require('cache').default;

type LoggerLike = { info: (msg: string) => void; warn: (msg: string) => void; debug: (msg: string) => void };

/**
 * The boot step of an API worker for the values held in the platform store:
 * loads the platform rows and this core's rows into the configuration, then
 * gives the loaded values to the readers this worker set up before the load
 * (their keys can have a row of this core):
 * - `http.trustedProxies`, compiled when the express app was built;
 * - `caching.isActive` / `caching.accessMaxAgeSeconds`, read when the cache
 *   module was loaded;
 * - `auth.passwordCheckConcurrency` / `auth.passwordCheckQueue`, the
 *   password-check slots, applied by a request-serving API worker only (the
 *   command-line tools, the master and the single-process entry points stay
 *   unlimited).
 * These keys apply at a restart of the workers: a later load (the periodic
 * check, a sibling's change) updates the configuration, not these readers.
 */
export async function loadStoreConfigAndReaders (opts: {
  config: ScopedConfig;
  logger: LoggerLike;
  db?: KvStore;
  poll?: boolean;
  requestServing?: boolean;
}): Promise<{ rev: number; keys: string[] } | null> {
  const { config, logger } = opts;
  const loaded = await runPlatformConfigBoot({ config, logger, db: opts.db, poll: opts.poll });
  configureTrustedProxies(config.get('http:trustedProxies') as string[] | null | undefined);
  await cache.loadConfiguration();
  if (opts.requestServing ?? isRequestServingProcess()) {
    const limit = describePasswordCheckLimit(config.get('auth')).settings;
    encryption.configureBcryptLimit(limit);
    logger.debug(`password checks: ${limit.concurrency} at a time, ${limit.queue} waiting`);
  }
  return loaded;
}
