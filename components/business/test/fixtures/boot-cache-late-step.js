/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * A process started as the server entry points start (platformConfig-bootCache.test.js):
 * the boiler with its override file and the same `lateSync` step as
 * bin/master.js and the API, HFS and previews workers (the boot cache read
 * before the logger is set up), outside the test setup (no
 * `skipOverrideConfig`). Prints `RESULT <json>`: the value of the cached key,
 * its scope and what the cache step did.
 *
 *   node boot-cache-late-step.js <config dir>
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const dir = process.argv[2];
const { getConfig } = require('@pryv/boiler').init({
  appName: 'boot-cache-late-step',
  baseConfigDir: dir,
  baseFilesDir: dir,
  skipOverrideConfig: false,
  lateSync: [(c) => { require('business/src/platformConfig/bootCache.ts').loadBootCache(c); }]
});

const config = await getConfig();
// The log lines of the step are deferred to after the logger's set-up: let them run.
await new Promise((resolve) => setImmediate(resolve));
const { bootCacheState } = require('business/src/platformConfig/bootCache.ts');
process.stdout.write('RESULT ' + JSON.stringify({
  level: config.get('logs:console:level'),
  scope: config.getScopeAndValue('logs:console:level')?.scope,
  state: bootCacheState()
}) + '\n');
process.exit(0);
