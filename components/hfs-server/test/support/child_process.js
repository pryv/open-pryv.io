/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const bluebird = require('bluebird');
const Application = require('../../src/application.ts').default;
const { flush } = require('../../src/metadata_updater.ts');
const { SeriesRowType, TypeRepository } = require('business').types;
const ChildProcess = require('test-helpers').child_process;
const { getConfig } = require('@pryv/boiler');
const typeRepo = new TypeRepository();

class ApplicationLauncher {
  app;
  constructor () {
    this.app = null;
  }

  /**
   * Called by the test process to mock out authentication: with `allowAll`
   * every token may read and write the series, otherwise every token is
   * refused.
   * @param {boolean} allowAll
   * @returns {void}
   */
  mockAuthentication (allowAll) {
    const app = this.app;
    if (app == null) { throw new Error('AF: app should not be null anymore'); }
    const context = app.context;
    context.metadata = this.produceMetadataLoader(allowAll);
  }

  /**
   * A metadata loader answering every series with the same fixed metadata
   * (`mass/kg` rows), readable and writable when `authTokenValid`.
   * @param {boolean} [authTokenValid]
   * @returns {any}
   */
  produceMetadataLoader (authTokenValid = true) {
    const seriesMeta = {
      authorId: 'mocked-access-id',
      canWrite: () => authTokenValid,
      canRead: () => authTokenValid,
      isTrashedOrDeleted: () => false,
      namespaceAndName: () => ['test', 'foo'],
      produceRowType: () => new SeriesRowType(typeRepo.lookup('mass/kg'))
    };
    return {
      forSeries: function forSeries () {
        return bluebird.resolve(seriesMeta);
      }
    };
  }

  // Replaces the metadata updater with a stub that records each
  // `scheduleUpdate` request; read them with `getMetadataUpdaterCalls`.
  /**
   * @returns {void}
   */
  mockMetadataUpdater () {
    const app = this.app;
    if (app == null) { throw new Error('AF: app should not be null anymore'); }
    this._metadataUpdaterCalls = [];
    const calls = this._metadataUpdaterCalls;
    app.context.metadataUpdater = {
      scheduleUpdate: (req) => {
        calls.push(req);
        return Promise.resolve({});
      }
    };
  }

  /**
   * @returns {Array}
   */
  getMetadataUpdaterCalls () {
    return this._metadataUpdaterCalls || [];
  }

  /**
   * Runs one series metadata flush here, in the HFS process, for a test that
   * listens for its notifications in another process.
   * @param {any} request an `UpdateRequest` of the metadata updater
   * @returns {Promise<void>}
   */
  async flushSeriesMetadata (request) {
    await flush({ request });
  }

  /**
   * @returns {Promise<void>}
   */
  async launch (injectSettings = {}) {
    const config = await getConfig();
    config.injectTestConfig(injectSettings);
    const app = (this.app = new Application());
    await app.init();
    await app.start();
  }
}
const appLauncher = new ApplicationLauncher();
const childProcess = new ChildProcess(appLauncher);
childProcess.run();
process.on('SIGTERM', () => {
  // Exit 100 ms after SIGTERM rather than at once.
  setTimeout(() => process.exit(0), 100);
});
