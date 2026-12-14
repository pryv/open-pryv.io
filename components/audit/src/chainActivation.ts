/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Hands `audit.chain.active` to the audit storage: every process that writes
 * audit records (the server's workers, and the command-line tools writing the
 * platform trail) calls it before its first write, so all of them chain or
 * none does. The per-user databases never read the configuration.
 */

type ConfigReader = { get: (key: string) => unknown };
type ChainingStorage = { useAuditChain?: (on: boolean) => boolean };

/**
 * Turns the chain on or off in `storage` per the configuration. Returns
 * whether records are chained from now on; null when the storage cannot
 * chain (no storage, or an engine without the chain).
 */
export function applyAuditChainConfig (storage: unknown, config: ConfigReader): boolean | null {
  const s = storage as ChainingStorage | null | undefined;
  if (s == null || typeof s.useAuditChain !== 'function') return null;
  return s.useAuditChain(config.get('audit:chain:active') === true);
}
