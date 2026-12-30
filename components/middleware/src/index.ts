/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const adminAuth = require('./adminAuth.ts').default;
const adminLockdown = require('./adminLockdown.ts').default;
const checkUserCore = require('./checkUserCore.ts').default;
const commonHeaders = require('./commonHeaders.ts').default;
const contentType = require('./contentType.ts');
const filesUploadSupport = require('./filesUploadSupport.ts').default;
const initContext = require('./initContext.ts').default;
const isAdminKey = require('./isAdminKey.ts').default;
const getAuth = require('./getAuth.ts').default;
const loadAccess = require('./loadAccess.ts').default;
const noSniff = require('./noSniff.ts').default;
const notFound = require('./notFound.ts').default;
const override = require('./override.ts').default;
const queryParser = require('./queryParser.ts').default;
const { refuseInvalidQuery } = require('./queryParser.ts');
const refuseLoneSurrogates = require('./refuseLoneSurrogates.ts').default;
const requestTrace = require('./requestTrace.ts').default;
const setMethodId = require('./setMethodId.ts').default;
const setMinimalMethodContext = require('./setMinimalMethodContext.ts').default;
const subdomainToPath = require('./subdomainToPath.ts').default;

export {
  adminAuth,
  adminLockdown,
  checkUserCore,
  commonHeaders,
  contentType,
  filesUploadSupport,
  initContext,
  isAdminKey,
  getAuth,
  loadAccess,
  noSniff,
  notFound,
  override,
  queryParser,
  refuseInvalidQuery,
  refuseLoneSurrogates,
  requestTrace,
  setMethodId,
  setMinimalMethodContext,
  subdomainToPath
};
