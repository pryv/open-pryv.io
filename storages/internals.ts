/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Host capabilities registry for storage engine plugins.
 *
 * Plugins can declare `requiredInternals` in their manifest.json.
 * The host (storages/index.ts) registers capabilities here, and passes the
 * requested subset to each engine's `init(config, getLogger, internals)`.
 *
 * Registered internals (see registerInternals in storages/index.ts):
 * - databasePG: the PostgreSQL connection, when PostgreSQL is the base engine
 * - storageLayer: the storage layer instance
 * - userLocalDirectory: resolves per-user local filesystem paths
 * - getEventFiles: the event attachments store
 * - cache: the cache component
 * - createUserAccountStorage: the account storage factory
 */

const registry: Record<string, unknown> = {};

/**
 * Register a host capability that plugins can request.
 * @param name - Capability name (e.g. 'userLocalDirectory')
 * @param value - The capability (function, object, etc.)
 */
function register (name: string, value: unknown): void {
  if (typeof name !== 'string' || !name) {
    throw new Error('Internal name must be a non-empty string');
  }
  registry[name] = value;
}

/**
 * Resolve the requested internals for a plugin.
 * @param requiredInternals - Names from manifest.requiredInternals
 * @param engineName - Engine name (for error messages)
 */
function resolve (requiredInternals: string[] | undefined, engineName: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!requiredInternals) return result;

  for (const name of requiredInternals) {
    if (!(name in registry)) {
      throw new Error(`Engine "${engineName}" requires internal "${name}" which is not registered. Available: ${Object.keys(registry).join(', ') || '(none)'}`);
    }
    result[name] = registry[name];
  }
  return result;
}

/**
 * Get all registered internals (for debugging).
 */
function listRegistered (): string[] {
  return Object.keys(registry);
}

/**
 * Clear all registered internals (for testing).
 */
function clearAll (): void {
  for (const key of Object.keys(registry)) {
    delete registry[key];
  }
}

/**
 * Check if a given internal is registered.
 */
function isRegistered (name: string): boolean {
  return name in registry;
}

export { register, resolve, listRegistered, isRegistered, clearAll };
