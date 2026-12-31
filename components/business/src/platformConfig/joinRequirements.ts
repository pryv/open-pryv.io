/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { listEntries, rowLoadable, configStoreSettings, SOURCE_LABEL } from './index.ts';
import type { KvStore } from './index.ts';

/**
 * What a core joining the platform needs from the platform store at its
 * first boot. Its bundle and its join carry only the cluster identity and the
 * platform secrets, and the install wizard writes nothing on a joining host:
 * the values the boot checks require (`BOOT_REQUIRED_KEYS`: the service
 * fields, the pages the mails link to while those mails are on, the trusted
 * applications) come from the store's rows, or its boot fails
 * ("Configuration is invalid") once its join token is spent.
 * `bin/bootstrap.js new-core` reads this before it mints a token.
 *
 * A row counts as the boot counts it: a well-formed row of the key whose
 * value the schema accepts (the rows a load keeps), holding a value the boot
 * check does not call missing (the same tests, `config-validation.js`
 * `bootRequiredValues`). Which mails are on is judged as the boot judges it,
 * on this core's configuration: a page is required when its mail is on both
 * in the files (the boot checks run before the store's load) and with the
 * store's rows over them (the check after the load). A joining core is
 * assumed to run like this one; its own files may differ (the CLI's override
 * flag).
 */

type ConfigReader = {
  get: (path: string) => unknown;
  getLocal?: (path: string) => unknown;
  getScopeAndValue?: (path: string) => { scope: string; value?: unknown } | null;
};

type Requirement = { key: string; isMissing: (value: unknown) => boolean };

/**
 * `ignored`: this core ignores the platform store (`platform.configStore.ignore`):
 * its platform runs on its files, nothing is checked. `missing`: the keys a
 * joining core requires that no row gives, in the order of `BOOT_REQUIRED_KEYS`.
 * Throws when the store cannot be read.
 */
export async function unseededBootKeys (config: ConfigReader, db: Pick<KvStore, 'listPlatformKvEntries'>): Promise<{ ignored: boolean; missing: string[] }> {
  if (configStoreSettings(config).ignore) return { ignored: true, missing: [] };
  const rows = new Map<string, unknown>();
  for (const entry of await listEntries(db as KvStore)) {
    if (rowLoadable(entry.key, entry.value)) rows.set(entry.key, entry.value);
  }
  const keyOf = (path: string): string => path.split(':').join('.');
  const view: ConfigReader = {
    get: (path) => rows.has(keyOf(path)) ? rows.get(keyOf(path)) : config.get(path),
    getLocal: (path) => config.getLocal?.(path),
    getScopeAndValue: (path) => {
      if (rows.has(keyOf(path))) return { scope: SOURCE_LABEL, value: rows.get(keyOf(path)) };
      return typeof config.getScopeAndValue === 'function' ? config.getScopeAndValue(path) : null;
    }
  };
  // Loaded at use: the boot checks' module reads this package's modules itself.
  const { bootRequiredValues } = ((await import('../../../../config/plugins/config-validation.js')) as { default: { bootRequiredValues: (config: ConfigReader) => Requirement[] } }).default;
  // As at the boot: a key is waited for when its check applies before the
  // load (the files' view), and fails when it still applies after it (the rows over them).
  const atChecks = new Set(bootRequiredValues(config).map((r) => r.key));
  const missing: string[] = [];
  for (const { key, isMissing } of bootRequiredValues(view)) {
    if (atChecks.has(key) && (!rows.has(key) || isMissing(rows.get(key)))) missing.push(key);
  }
  return { ignored: false, missing };
}
