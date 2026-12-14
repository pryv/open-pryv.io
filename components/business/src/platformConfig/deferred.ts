/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { keyDef, configStoreSettings, isPinnedLocal, BOOT_REQUIRED_KEYS } from './index.ts';

/**
 * Boot requirements that name a value the platform store may hold
 * (`BOOT_REQUIRED_KEYS`: the service fields, the pages the mails link to,
 * the trusted applications). The boot checks (config/plugins/config-validation.js)
 * run before the process loads the store: a key with no value at all there
 * (neither in the files nor in the boot cache) is deferred instead of
 * refusing the boot, and settled once the process loaded the store
 * (`settleDeferred`, right after the load in the master and in each API
 * worker): still without a value, the boot fails then, with the boot
 * check's own message. Nothing is deferred on a core that ignores the store
 * (`platform.configStore.ignore`) or pins the key to its files, nor for a
 * value that is present but wrong (a placeholder, a malformed entry).
 */

type ConfigReader = { get: (key: string) => unknown; getLocal?: (key: string) => unknown };
type Deferred = { key: string; message: string; recheck: (config: ConfigReader) => string | null };

const pending: Deferred[] = [];

/**
 * The function the boot checks call for a missing required value: records it
 * and answers true when the store may still give it, else false (the check
 * reports its problem as before). Null when nothing may be deferred here.
 * `recheck` answers the problem still found once the store is loaded, or null.
 */
export function deferrer (config: ConfigReader): ((key: string, message: string, recheck: (config: ConfigReader) => string | null) => boolean) | null {
  const settings = configStoreSettings(config);
  if (settings.ignore) return null;
  return (key, message, recheck) => {
    if (!BOOT_REQUIRED_KEYS.includes(key) || keyDef(key) == null || isPinnedLocal(settings, key)) return false;
    if (!pending.some((d) => d.key === key)) pending.push({ key, message, recheck });
    return true;
  };
}

/** Forgets the requirements deferred (a new pass of the boot checks). */
export function resetDeferred (): void {
  pending.length = 0;
}

/** The requirements deferred in this process, not yet settled. */
export function deferredRequirements (): Array<{ key: string; message: string }> {
  return pending.map(({ key, message }) => ({ key, message }));
}

/**
 * Once the process loaded the store (or tried to): the deferred requirements
 * still not met, each as the boot check said it, with why the store did not
 * give it; empty when every one is met. The list is cleared.
 */
export function settleDeferred (config: ConfigReader, storeAnswered: boolean): string[] {
  const out: string[] = [];
  for (const d of pending) {
    let problem: string | null;
    try {
      problem = d.recheck(config);
    } catch (err) {
      problem = d.message + ' (' + (err as Error).message + ')';
    }
    if (problem != null) {
      out.push(problem + (storeAnswered ? ', and the platform store holds no value for it' : ', and the platform store did not answer at boot'));
    }
  }
  pending.length = 0;
  return out;
}
