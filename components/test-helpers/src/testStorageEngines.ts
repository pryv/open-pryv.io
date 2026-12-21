/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);

/**
 * The storage engines a test run selects (`STORAGE_ENGINE`, set by the
 * `test` / `test-sqlite` recipes), applied to the test process and handed
 * over to the processes a test starts.
 */

const ENGINE_KINDS = ['base', 'series', 'file', 'audit'];

/**
 * Apply `STORAGE_ENGINE=sqlite` to this process's config: SQLite base
 * storage, series following the base engine unless `storages__series__engine`
 * says otherwise, file storage from `storages__file__engine` (default
 * filesystem). Set in the memory scope, so `injectTestConfig` resets keep it.
 *
 * Call it right after `boiler.init()` and before any storage initialises.
 * Under `STORAGE_ENGINE=postgresql` it changes nothing: PostgreSQL is the
 * default engine.
 */
export function applyTestStorageEngine (): void {
  if (process.env.STORAGE_ENGINE !== 'sqlite') return;
  const { getConfigUnsafe } = require('@pryv/boiler');
  const { resolveTestFileEngine } = require('./resolveTestFileEngine.ts');
  const { resolveTestSeriesEngine } = require('./resolveTestSeriesEngine.ts');
  const cfg = getConfigUnsafe(true);
  cfg.set('storages:base:engine', 'sqlite');
  cfg.set('storages:series:engine', resolveTestSeriesEngine('sqlite'));
  // Honour `storages__file__engine` over the 'filesystem' default so this
  // memory-scope value agrees with the env source forked children read.
  cfg.set('storages:file:engine', resolveTestFileEngine());
}

/**
 * The config subtrees that hold the connection settings of the storages and
 * the broker: where a process finds its databases, not what it does with them.
 * Every scalar `config/test-config.yml` sets below one of them is forwarded
 * (a local copy of that file is where a parallel checkout keeps its own
 * ports), plus `BASE_CONNECTION_KEYS` whatever the file says.
 */
const CONNECTION_ROOTS = ['storages:engines', 'tcpBroker'];

/**
 * Connection settings forwarded even when `config/test-config.yml` leaves
 * them out: the test process may still have them from its environment or its
 * memory scope (parallel workers move rqlite, the broker and the database).
 */
const BASE_CONNECTION_KEYS = [
  'storages:engines:postgresql:host',
  'storages:engines:postgresql:port',
  'storages:engines:postgresql:database',
  'storages:engines:postgresql:user',
  'storages:engines:rqlite:url',
  'storages:engines:rqlite:raftPort',
  'storages:engines:influxdb:host',
  'storages:engines:influxdb:port',
  'tcpBroker:port'
];

/**
 * Never forwarded: a credential stays in the files the child reads, it does
 * not travel in an environment other processes can list.
 */
const SECRET_LEAF = /pass(word)?|secret|token|key$/i;

const TEST_CONFIG_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../config/test-config.yml');

/** The `a:b:c` paths of the scalar leaves of a parsed YAML object. */
function scalarPaths (value: unknown, prefix: string, out: string[]): string[] {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    if (prefix !== '') out.push(prefix);
    return out;
  }
  for (const [k, v] of Object.entries(value)) scalarPaths(v, prefix === '' ? k : prefix + ':' + k, out);
  return out;
}

/** The scalar paths a YAML (or JSON) config file sets; none when it cannot be read. */
function pathsSetIn (file: string): string[] {
  let parsed: unknown;
  try {
    parsed = require('js-yaml').load(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  return scalarPaths(parsed, '', []);
}

/**
 * The connection settings a child process must share with this test process:
 * the scalars below `CONNECTION_ROOTS` that `config/test-config.yml` sets, and
 * `BASE_CONNECTION_KEYS`. Secret leaves (`SECRET_LEAF`) are left out.
 */
function connectionKeys (): string[] {
  const fromTestConfig = pathsSetIn(TEST_CONFIG_FILE)
    .filter((p) => CONNECTION_ROOTS.some((root) => p === root || p.startsWith(root + ':')));
  const keys = [...new Set([...BASE_CONNECTION_KEYS, ...fromTestConfig])];
  return keys.filter((p) => !SECRET_LEAF.test(p.split(':').pop() as string));
}

type ChildEnvOptions = {
  /**
   * The `--config <file>` the child is started with. A key that file sets is
   * not forwarded, so the file's value holds: boiler puts the environment
   * above a `--config` file.
   */
  configFile?: string;
};

/**
 * Environment variables that make a separate process (a `bin/` tool run by a
 * test) use the same storage engines, and the same databases and broker, as
 * this test process.
 *
 * The test process holds its engines in the memory config scope, which a
 * child process never sees: it reads the config files and its environment
 * only, so without these it would run on the default engines while the test
 * fixtures live elsewhere.
 *
 * The connection settings (`connectionKeys()`: storage hosts, ports,
 * database, user, the rqlite url, the broker port) travel too. A child started
 * with `--config <file>` loads that file INSTEAD of `config/test-config.yml`,
 * so without them it would reach the default ports, which belong to another
 * checkout when several run side by side, and write into that checkout's
 * stores. Pass `{ configFile }` for such a child: the keys the file sets are
 * then left to the file. Passwords and other secrets are never forwarded.
 */
export function childStorageEngineEnv (options: ChildEnvOptions = {}): Record<string, string> {
  const { getConfigUnsafe } = require('@pryv/boiler');
  const config = getConfigUnsafe(true);
  const setByFile = new Set(options.configFile != null ? pathsSetIn(options.configFile) : []);
  const keys = [
    ...ENGINE_KINDS.map((kind) => 'storages:' + kind + ':engine'),
    ...connectionKeys()
  ];
  const env: Record<string, string> = {};
  for (const key of keys) {
    if (setByFile.has(key)) continue;
    const value = config.get(key);
    if (value == null || value === '' || typeof value === 'object') continue;
    env[key.split(':').join('__')] = String(value);
  }
  return env;
}

/** Same as `childStorageEngineEnv()`: the environment of a process a test starts. */
export const childTestEnv = childStorageEngineEnv;

export default { applyTestStorageEngine, childStorageEngineEnv, childTestEnv };
