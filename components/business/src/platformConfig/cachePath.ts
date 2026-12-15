/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import path from 'node:path';

/**
 * Where this core keeps the boot cache of the platform configuration
 * (`bootCache.ts`), read from the core's own configuration only. No import
 * of the platform configuration: the schema's local checks use it too.
 *
 *   platform.configStore.cacheFile  PER-CORE  an absolute path, or false (no cache);
 *                                             unset: platform-config-cache.json beside
 *                                             the user data root (storages.engines.sqlite.path)
 *
 * A relative path is refused (a boot problem, `cacheFileSettingProblem`):
 * it would resolve against the working directory of each process, so a
 * command line run from another directory would read another file than the
 * service.
 */

export const CACHE_FILE_NAME = 'platform-config-cache.json';

type Reader = { get: (key: string) => unknown; getLocal?: (key: string) => unknown };

function readLocal (config: Reader, p: string): unknown {
  return typeof config.getLocal === 'function' ? config.getLocal(p) : config.get(p);
}

/** What `platform.configStore.cacheFile` holds that this release refuses, or null (unset, false, an absolute path). */
export function cacheFileSettingProblem (raw: unknown): string | null {
  if (raw == null || raw === false || raw === 'false') return null;
  if (typeof raw !== 'string' || raw.trim() === '') return 'must be false or an absolute path';
  if (!path.isAbsolute(raw)) return `must be false or an absolute path (${JSON.stringify(raw)} would depend on the working directory of each process)`;
  return null;
}

/**
 * The cache file: `platform.configStore.cacheFile` (an absolute path), else
 * `platform-config-cache.json` beside the user data root
 * (`storages.engines.sqlite.path`); null when it is `false`, not a value
 * this release accepts, or no path is known.
 */
export function cacheFilePath (config: Reader): string | null {
  const raw = readLocal(config, 'platform:configStore:cacheFile');
  if (raw === false || raw === 'false') return null;
  if (raw != null) return cacheFileSettingProblem(raw) == null ? path.resolve(raw as string) : null;
  const root = readLocal(config, 'storages:engines:sqlite:path');
  if (typeof root !== 'string' || root === '' || root.includes('REPLACE')) return null;
  return path.join(path.dirname(path.resolve(root)), CACHE_FILE_NAME);
}
