/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// Entry point forked by test-helpers' TestServerContext (its default child).

const Server = require('../../src/server.ts').default;
const { getApplication } = require('api-server/src/application.ts');
const ChildProcess = require('test-helpers').child_process;
const { getLogger, getConfig } = require('@pryv/boiler');
const logger = getLogger('child_process');

class ApplicationLauncher {
  app;
  constructor () {
    this.app = null;
  }

  /**
   * @param {any} injectSettings
   * @returns {Promise<any>}
   */
  async launch (injectSettings) {
    try {
      logger.debug('launch with settings', injectSettings);
      const config = await getConfig();
      // The settings go in the config's 'test' scope. TestServerContext.spawn
      // sends the child's HTTP ports, `testNotifications`, the caller's
      // custom settings and, under STORAGE_ENGINE=sqlite, the parent's
      // resolved `storages.{base,series,file}.engine`, so the child runs on
      // the same engines as the parent.
      config.injectTestConfig(injectSettings);
      const app = (this.app = getApplication());
      await app.initiate();
      const server = new Server();
      return server.start();
    } catch (e) {
      // this is necessary for debug process as Error is not forwarded correctly
      logger.error('Error during child_process.launch()', e);
      throw e;
    }
  }
}
const appLauncher = new ApplicationLauncher();
const clientProcess = new ChildProcess(appLauncher);
clientProcess.run();
