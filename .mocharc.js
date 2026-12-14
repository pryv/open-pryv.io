/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Base Mocha configuration for all components
 *
 * Environment variables:
 * - MOCHA_PARALLEL=1: Enable parallel test execution
 * - MOCHA_NON_PARALLEL=1: Run only tests excluded from parallel mode
 * - MOCHA_SHARD=k/n: Run only the k-th of n disjoint slices of the test files
 *   (1-based; files sorted by path, file i goes to slice (i mod n) + 1). CI uses
 *   it to split the largest component over several jobs (scripts/ci-test-shard).
 *
 * Usage in component .mocharc.js:
 *   const { createConfig } = require('../../.mocharc.js');
 *   module.exports = createConfig({
 *     require: 'test/helpers.js',  // optional
 *     timeout: 5000,               // optional override
 *     nonParallelTests: [...]      // optional exclusion list
 *   });
 */

const os = require('os');
const isParallel = process.env.MOCHA_PARALLEL === '1';
const isNonParallelOnly = process.env.MOCHA_NON_PARALLEL === '1';

// Default to `cpuCount - 1` jobs so high-core CI / dev machines actually
// scale, while leaving 1 core for the OS + supporting daemons (PG,
// rqlite). Overridable per-component via `createConfig({ parallelJobs: N })`
// or globally via `MOCHA_JOBS=N` env var. Lower bound = 2 (parallel mode
// with 1 worker is pointless).
const cpuCount = os.cpus().length;
const envJobs = parseInt(process.env.MOCHA_JOBS || '', 10);
const defaultParallelJobs = Number.isFinite(envJobs) && envJobs > 0
  ? envJobs
  : Math.max(2, cpuCount - 1);

// Base configuration
const baseConfig = {
  exit: true,
  slow: 75,
  timeout: 2000,
  ui: 'bdd',
  diff: true,
  reporter: 'dot',
  spec: 'test/**/*.test.js'
};

/**
 * Create a mocha config for a component
 * @param {Object} options - Configuration options
 * @param {string} [options.require] - Module to require before tests
 * @param {number} [options.timeout] - Test timeout in ms
 * @param {number} [options.slow] - Slow test threshold in ms
 * @param {string[]} [options.nonParallelTests] - Tests to exclude from parallel mode
 * @param {number} [options.parallelJobs] - Number of parallel jobs (default: 2)
 * @returns {Object} Mocha configuration
 */
function createConfig (options = {}) {
  const {
    require: requireModule,
    timeout = baseConfig.timeout,
    slow = baseConfig.slow,
    nonParallelTests = [],
    parallelJobs = defaultParallelJobs
  } = options;

  const config = {
    ...baseConfig,
    slow,
    timeout: isParallel ? timeout * 2 : timeout
  };

  if (requireModule) {
    config.require = Array.isArray(requireModule) ? requireModule : [requireModule];
  }

  if (isNonParallelOnly && nonParallelTests.length > 0) {
    // Run only the non-parallel tests
    config.spec = nonParallelTests;
  } else if (isParallel) {
    config.parallel = true;
    config.jobs = parallelJobs;
    if (nonParallelTests.length > 0) {
      config.ignore = nonParallelTests;
    }
  }

  // Test files named on the command line replace the default spec: mocha
  // otherwise adds them to it and runs the whole component.
  if (cliTestFiles(process.argv.slice(2)).length > 0) {
    delete config.spec;
    return config;
  }

  const shard = parseShard(process.env.MOCHA_SHARD);
  if (shard != null) {
    config.spec = shardFiles(expandSpec(config.spec), shard.index, shard.total);
  }

  return config;
}

// Options whose next argument is a value that may be a file, not a test file.
const FILE_VALUE_OPTIONS = new Set(['--require', '-r', '--file', '--config', '--package', '--ignore', '--exclude', '--spec']);

/**
 * The positional arguments of the mocha command line that name existing
 * script files (relative to the current directory).
 * @param {string[]} argv
 * @returns {string[]}
 */
function cliTestFiles (argv) {
  const fs = require('fs');
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('-')) continue;
    if (i > 0 && FILE_VALUE_OPTIONS.has(argv[i - 1])) continue;
    if (!/\.[cm]?[jt]s$/.test(arg)) continue;
    try {
      if (fs.statSync(arg).isFile()) files.push(arg);
    } catch (e) { /* not a file */ }
  }
  return files;
}

/**
 * Parse a `k/n` shard value; null when unset or empty.
 * @param {string|undefined} value
 * @returns {{ index: number, total: number } | null}
 */
function parseShard (value) {
  if (value == null || value === '') return null;
  const m = /^(\d+)\/(\d+)$/.exec(value);
  const index = m ? parseInt(m[1], 10) : NaN;
  const total = m ? parseInt(m[2], 10) : NaN;
  if (!(total >= 1 && index >= 1 && index <= total)) {
    throw new Error(`MOCHA_SHARD must be "k/n" with 1 <= k <= n, got "${value}"`);
  }
  return { index, total };
}

/**
 * The test files a spec (glob or list of globs / paths) matches, relative to
 * the current directory, sorted and without duplicates.
 * @param {string|string[]} spec
 * @returns {string[]}
 */
function expandSpec (spec) {
  const glob = require('glob');
  const files = [].concat(spec).flatMap((pattern) => glob.sync(pattern));
  return [...new Set(files)].sort();
}

/**
 * The k-th (1-based) of n disjoint slices of a sorted file list.
 * @param {string[]} files
 * @param {number} index
 * @param {number} total
 * @returns {string[]}
 */
function shardFiles (files, index, total) {
  return files.filter((file, i) => i % total === index - 1);
}

// Export both the base config (for direct use) and the factory function
module.exports = baseConfig;
module.exports.createConfig = createConfig;
module.exports.isParallel = isParallel;
module.exports.isNonParallelOnly = isNonParallelOnly;
