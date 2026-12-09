/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import type { Logger } from '@pryv/boiler';
const require = createRequire(import.meta.url);

const { getConfig, getLogger } = require('@pryv/boiler');
const { validateUserStorage } = require('storages/interfaces/baseStorage/UserStorage.ts');
const { validateAccessesStorage } = require('storages/interfaces/baseStorage/AccessesStorage.ts');
const { validateSessions } = require('storages/interfaces/baseStorage/Sessions.ts');
const { validatePasswordResetRequests } = require('storages/interfaces/baseStorage/PasswordResetRequests.ts');
const { pluginLoader } = require('storages');

type Connection = { waitForConnection: () => Promise<unknown> };
type IntegrityOpts = { integrityAccesses?: unknown; tokenProtection?: unknown };

/**
 * 'StorageLayer' is a component that contains all the vertical registries
 * for various database models.
 *
 * Engine selection is handled by the pluginLoader: the baseStorage engine
 * provides an `initStorageLayer()` method that populates this instance.
 */
class StorageLayer {
  connection: Connection | null = null;
  engine: string = '';
  passwordResetRequests: unknown = null;
  sessions: unknown = null;
  accesses: unknown = null;
  profile: unknown = null;
  streams: unknown = null;
  events: unknown = null;
  webhooks: unknown = null;
  logger!: Logger;

  /**
   * Initialize the storage layer.
   * @param connection - Database connection (DatabasePG instance, or null
   *   for SQLite).
   * @param [options] - Additional options from the barrel.
   * @param [options.integrityAccesses] - Integrity module for accesses.
   * @param [options.tokenProtection] - Keyed hash + encrypted copy of access
   *   tokens and session ids (default: resolved from the configuration).
   */
  async init (connection: Connection | null, options: IntegrityOpts = {}) {
    if (this.connection != null) {
      this.logger.info('Already initialized');
      return;
    }

    const config = await getConfig();
    this.logger = getLogger('storage');

    this.engine = pluginLoader.getEngineFor('baseStorage');

    // Read at each use, not now: the storages start before the platform
    // configuration is loaded, and a value held in the platform store
    // applies at once (a non-number reads as the engine's default).
    const passwordResetRequestMaxAge = () => config.get('auth:passwordResetRequestMaxAge');
    const sessionMaxAge = () => config.get('auth:sessionMaxAge');

    const engineModule = pluginLoader.getEngineModule(this.engine);
    await engineModule.initStorageLayer(this, connection, {
      passwordResetRequestMaxAge,
      sessionMaxAge,
      integrityAccesses: options.integrityAccesses,
      tokenProtection: options.tokenProtection ??
        require('business/src/accesses/tokenProtection.ts').resolveTokenProtection(config)
    });

    // Validate all storage instances against their interface contracts
    validateUserStorage(this.accesses);
    validateAccessesStorage(this.accesses);
    validateUserStorage(this.profile);
    validateUserStorage(this.streams);
    validateUserStorage(this.webhooks);
    validateSessions(this.sessions);
    validatePasswordResetRequests(this.passwordResetRequests);
  }

  // iterateAllEvents() and getAllUserIdsFromCollections() are set by the engine's initStorageLayer()

  async waitForConnection () {
    const database = this.connection;
    return await database!.waitForConnection();
  }
}
export { StorageLayer };
