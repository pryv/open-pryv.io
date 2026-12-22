/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const request = require('./request.ts').default;
const DynamicInstanceManager = require('./DynamicInstanceManager.ts').default;
const instanceTestSetup = require('./instanceTestSetup.ts');
const { TestServerContext, TestServer } = require('./TestServerContext.ts');
const childProcess = require('./child_process.ts').default;
const syncPrimitives = require('./condition_variable.ts');
const databaseFixture = require('./databaseFixture.ts').default;
const portAllocator = require('./portAllocator.ts');
const parallelTestHelper = require('./parallelTestHelper.ts');
const parallelWorkerSetup = require('./parallelWorkerSetup.ts');
const systemStreamFilters = require('./systemStreamFilters.ts');
const { withInjectedConfig, injectTestConfigSnapshot, snapshotMemoryConfig, withMemoryConfig } = require('./withInjectedConfig.ts');
const { listeningAgent } = require('./listeningAgent.ts');
const { pollUntil } = require('./pollUntil.ts');
const { uniqueName } = require('./uniqueName.ts');
const portHolder = require('./portHolder.ts');
const { childStorageEngineEnv, childTestEnv } = require('./testStorageEngines.ts');

// Pattern C helpers (helpers-c.ts) is NOT exported here due to circular dependency.
// Load it directly via: require('test-helpers/src/helpers-c.ts')

// Loaded eagerly: lazy getters (Object.defineProperty) don't work on an ESM
// namespace object.
const attachmentsCheck = require('./attachmentsCheck.ts');
const data = require('./data.ts');
const dynData = require('./dynData.ts').default;
const dependencies = require('./dependencies.ts').default;

export {
  request,
  DynamicInstanceManager,
  instanceTestSetup,
  TestServerContext,
  TestServer,
  // eslint-disable-next-line camelcase -- public export name, read by consumers as `child_process`
  childProcess as child_process,
  syncPrimitives,
  databaseFixture,
  portAllocator,
  portHolder,
  parallelTestHelper,
  parallelWorkerSetup,
  systemStreamFilters,
  attachmentsCheck,
  data,
  dynData,
  dependencies,
  withInjectedConfig,
  injectTestConfigSnapshot,
  snapshotMemoryConfig,
  withMemoryConfig,
  listeningAgent,
  pollUntil,
  uniqueName,
  childStorageEngineEnv,
  childTestEnv
};
