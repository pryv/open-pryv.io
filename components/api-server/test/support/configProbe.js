/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Spawned by child-test-env.test.js: loads the configuration as a `bin/` tool
// does (the repository's config directory, `--config <file>` from the
// arguments, the environment above it), then prints the values of the keys
// named in PROBE_KEYS (a JSON array) on one `PROBE=` line, and exits.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../');
const boiler = require('@pryv/boiler');
boiler.init({
  appName: 'config-probe',
  baseFilesDir: REPO_ROOT,
  baseConfigDir: path.join(REPO_ROOT, 'config')
});
const config = boiler.getConfigUnsafe(true);
const keys = JSON.parse(process.env.PROBE_KEYS || '[]');
const values = Object.fromEntries(keys.map((key) => [key, config.get(key) ?? null]));
process.stdout.write('PROBE=' + JSON.stringify(values) + '\n', () => process.exit(0));
