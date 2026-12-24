/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { SCHEMA, CORE_SCHEMA } from './schema.ts';
import type { SchemaMap } from './schema.ts';
import { cacheFileSettingProblem } from './cachePath.ts';

/**
 * This core's switch over the platform-wide configuration held in the
 * platform store, read from the core's own files only (never from the store):
 *
 *   platform.configStore.ignore     PER-CORE  true: the core loads no value from the store (false)
 *   platform.configStore.localOnly  PER-CORE  configuration keys the core always takes from its files ([])
 *   platform.configStore.cacheFile  PER-CORE  the boot cache: an absolute path, or false (cachePath.ts)
 *   platform.configStore.secrets    PER-CORE  false: no secret row applied, written through or cached here (true)
 *   platform.configStore.startWithoutStore  PER-CORE  false: the master never starts on its boot cache
 *                                    while the store does not answer, it waits for the store (true)
 *
 * - `secrets: false`: a core under a rule "no third-party credential outside
 *   this host's files": it applies no secret row (`notApplied: secrets-off`),
 *   refuses a secret written through it (403 `platform-config-secrets-off`) and
 *   caches none. A release that predates the setting ignores it.
 * - `ignore: true`: the escape hatch for a harmful row. The core keeps its
 *   files' values for every key (one warning at boot); it still serves the
 *   platform configuration routes, so the row can be removed through it.
 * - `localOnly`: keys pinned to this core's files (a core under a stricter
 *   regulation keeps its own policy). An entry is a key the store may hold,
 *   or a dotted prefix of such keys (`oauth.clientRegistration` pins all of
 *   its leaves). Rows of those keys are not loaded on this core, the list
 *   route shows them `pinnedLocal`, and a write of one through this core is
 *   refused (`platform-config-pinned`). Removing a row through this core
 *   stays possible: the pin protects what this core reads, which a removal
 *   does not change, and the same holder could remove it through any other
 *   core (the permissions are platform-wide), so refusing it would add no
 *   protection and would close the escape hatch on what may be the only
 *   reachable core. (A removal is not always a tightening: the other cores
 *   go back to their files, which may be laxer than the row.)
 *
 * Neither switch is visible from another core: the core still records the
 * revision it read, so `coresBehind` does not list it although it does not
 * apply the keys it ignores or pins. Ask a core's own list route
 * (`configStore`, `pinnedLocal`, `notApplied`) to know what it applies.
 *
 * An entry naming no key of this release is a boot problem (as for
 * `admin.lockdown`): a mistyped key that silently pins nothing is worse. A
 * block written for a newer release stops an older core.
 */

type ConfigReader = { get: (key: string) => unknown; getLocal?: (key: string) => unknown };

export type ConfigStoreReport = { problems: Array<{ message: string; path: string[] }>; warnings: string[] };
/**
 * `secrets`: false when this core applies, writes and caches no secret row (`platform.configStore.secrets: false`).
 * `startWithoutStore`: false when the master never starts on its boot cache while the store does not answer.
 */
export type ConfigStoreSettings = { ignore: boolean; localOnly: string[]; secrets: boolean; startWithoutStore: boolean };

const MAX_LOCAL_ONLY = 200;

function readLocal (config: ConfigReader, path: string): unknown {
  return typeof config.getLocal === 'function' ? config.getLocal(path) : config.get(path);
}

/** The keys an entry may name: the platform keys and the per-core keys (both pinned the same way). */
let schemas: readonly SchemaMap[] = [SCHEMA, CORE_SCHEMA];

/** Tests only (index.ts `setSchemaForTests` / `setCoreSchemaForTests`): the schemas entries are checked against. */
export function setSwitchSchemasForTests (platform: SchemaMap, core: SchemaMap): void {
  schemas = [platform, core];
}

function knownKeys (): string[] {
  return schemas.flatMap((s) => Object.keys(s));
}

/** Whether `entry` names a schema key (platform or per-core) or is a dotted prefix of one. */
function namesSchemaKeys (entry: string): boolean {
  return knownKeys().some((key) => key === entry || key.startsWith(entry + '.'));
}

function resolve (config: ConfigReader): { settings: ConfigStoreSettings; report: ConfigStoreReport } {
  const problems: ConfigStoreReport['problems'] = [];
  const warnings: string[] = [];
  const problem = (path: string, message: string) => problems.push({ message: `${path} ${message}`, path: path.split('.') });

  const rawIgnore = readLocal(config, 'platform:configStore:ignore');
  let ignore = false;
  if (rawIgnore != null) {
    if (rawIgnore === true || rawIgnore === 'true') ignore = true;
    else if (rawIgnore !== false && rawIgnore !== 'false') problem('platform.configStore.ignore', 'must be true or false');
  }

  const localOnly: string[] = [];
  const rawList = readLocal(config, 'platform:configStore:localOnly');
  if (rawList != null) {
    if (!Array.isArray(rawList) || rawList.length > MAX_LOCAL_ONLY) {
      problem('platform.configStore.localOnly', `must be a list (at most ${MAX_LOCAL_ONLY}) of platform configuration keys`);
    } else {
      for (const entry of rawList) {
        if (typeof entry !== 'string' || !namesSchemaKeys(entry)) {
          problem('platform.configStore.localOnly', `holds ${JSON.stringify(entry)}, which names no key the platform store holds in this release ` +
            `(known: ${knownKeys().sort().join(', ')})`);
        } else if (!localOnly.includes(entry)) {
          localOnly.push(entry);
        }
      }
    }
  }
  const cacheFileProblem = cacheFileSettingProblem(readLocal(config, 'platform:configStore:cacheFile'));
  if (cacheFileProblem != null) problem('platform.configStore.cacheFile', cacheFileProblem);
  if (ignore && localOnly.length > 0) {
    warnings.push("'platform.configStore.localOnly' is set but not used: 'platform.configStore.ignore' is true, this core loads no value from the platform store.");
  }
  // Fails closed: anything but true / unset keeps the secrets out.
  const rawSecrets = readLocal(config, 'platform:configStore:secrets');
  let secrets = true;
  if (rawSecrets != null) {
    if (rawSecrets === false || rawSecrets === 'false') secrets = false;
    else if (rawSecrets !== true && rawSecrets !== 'true') {
      secrets = false;
      problem('platform.configStore.secrets', 'must be true or false');
    }
  }
  // Fails closed: anything but true / unset keeps today's start, which needs the store.
  const rawStart = readLocal(config, 'platform:configStore:startWithoutStore');
  let startWithoutStore = true;
  if (rawStart != null) {
    if (rawStart === false || rawStart === 'false') startWithoutStore = false;
    else if (rawStart !== true && rawStart !== 'true') {
      startWithoutStore = false;
      problem('platform.configStore.startWithoutStore', 'must be true or false');
    }
  }
  return { settings: { ignore, localOnly, secrets, startWithoutStore }, report: { problems, warnings } };
}

/** Problems (the boot refuses them) and warnings of `platform.configStore`. */
export function describeConfigStore (config: ConfigReader): ConfigStoreReport {
  return resolve(config).report;
}

/** The switch in force (invalid entries left out: the core does not boot with them). */
export function configStoreSettings (config: ConfigReader): ConfigStoreSettings {
  return resolve(config).settings;
}

/** Whether this core takes `key` from its own files whatever the store holds (`localOnly`, not `ignore`). */
export function isPinnedLocal (settings: ConfigStoreSettings, key: string): boolean {
  return settings.localOnly.some((entry) => key === entry || key.startsWith(entry + '.'));
}
