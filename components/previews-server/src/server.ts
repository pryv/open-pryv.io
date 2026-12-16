/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = require('path').dirname(__filename);

const path = require('path');
const { getConfig, getLogger } = require('@pryv/boiler').init({
  appName: 'previews-server',
  baseFilesDir: path.resolve(__dirname, '../../../'),
  baseConfigDir: path.resolve(__dirname, '../../../config/'),
  extraConfigs: [
    {
      scope: 'serviceInfo',
      key: 'service',
      urlFromKey: 'serviceInfoUrl'
    },
    {
      scope: 'defaults-paths',
      file: path.resolve(__dirname, '../../../config/plugins/paths-config.js')
    },
    {
      pluginAsync: require('../../../config/plugins/systemStreams')
    }
  ],
  // The platform configuration's boot cache, before the logger and the storages (platformConfig/bootCache.ts).
  lateSync: [(c: unknown) => { require('business/src/platformConfig/bootCache.ts').loadBootCache(c); }]
});
const http = require('http');
const middleware = require('middleware');
const storage = require('storage');
const utils = require('utils');
const { testMessaging } = require('messages');
const accountStreams = require('business/src/system-streams/index.ts');
const ExtensionLoader = utils.extension.ExtensionLoader;
// `customExtensions` config section (see default-config.yml)
type CustomExtensionsSettings = { defaultFolder?: string; customAuthStepFn?: string };
function loadCustomAuthStepFn (customExtensions: CustomExtensionsSettings) {
  const defaultFolder = customExtensions.defaultFolder;
  const customAuthStepFnPath = customExtensions.customAuthStepFn;
  const loader = new ExtensionLoader(defaultFolder);
  if (customAuthStepFnPath != null && customAuthStepFnPath !== '') { return loader.loadFrom(customAuthStepFnPath); }
  return loader.load('customAuthStepFn');
}
async function start () {
  /**
   * Runs the server.
   * Launch with `node server [options]`.
   */
  // load config settings
  const config = await getConfig();
  await accountStreams.init();
  const customAuthStepExt = loadCustomAuthStepFn(config.get('customExtensions'));
  const logger = getLogger('server');
  const storageLayer = await storage.getStorageLayer();
  // Platform-wide values held in the platform store (the session lifetime,
  // read at each use of a personal token; the auto-deletion lock), loaded
  // before it serves and checked every platform.configPollSeconds.
  await require('business/src/platformConfig/boot.ts').runPlatformConfigBoot({ config, logger: getLogger('platform-config') });
  // The access cache read `caching.*` when its module was loaded, before this
  // load: it takes the loaded values (a row of this core) once, here.
  await require('cache').default.loadConfiguration();
  // A site of the platform store whose name an account holds is not served on
  // this core: the username-rewriter (expressApp.ts) gives that host to the
  // account, as the API workers do (siteSources.ts withholdUnservedSiteNames).
  {
    const { withholdUnservedSiteNames } = require('business/src/platformConfig/siteSources.ts');
    const withheld: string[] = await withholdUnservedSiteNames(config, async () => ({
      usersRepository: await require('business/src/users/index.ts').getUsersRepository(),
      platform: await require('platform').getPlatform()
    }), getLogger('hosted-sites'));
    if (withheld.length > 0) logger.info('sites of the platform store not served on this core, their hosts read as accounts\': ' + withheld.join(', '));
  }
  const initContextMiddleware = middleware.initContext(storageLayer, customAuthStepExt && customAuthStepExt.fn);
  const loadAccessMiddleware = middleware.loadAccess(storageLayer);
  const { expressApp, routesDefined } = require('./expressApp.ts').default(await middleware.commonHeaders(), require('./middleware/errors.ts').default(logger), middleware.requestTrace(null, logger));
  // setup routes
  require('./routes/index.ts').default(expressApp);
  await require('./routes/event-previews.ts').default(expressApp, initContextMiddleware, loadAccessMiddleware, logger);
  // Finalize middleware stack:
  routesDefined();
  // setup HTTP
  const server = http.createServer(expressApp);
  // Go
  const testNotifier = await testMessaging.getTestNotifier();
  await storageLayer.waitForConnection();
  const backlog = 512;
  server.listen(config.get('http:previewsPort'), config.get('http:ip'), backlog, function () {
    const address = server.address();
    const protocol = server.key ? 'https' : 'http';
    server.url = protocol + '://' + address.address + ':' + address.port;
    const infostr = 'Preview server v' +
            require('../package.json').version +
            ' [' +
            expressApp.settings.env +
            '] listening on ' +
            server.url;
    logger.info(infostr);
    // all right
    logger.debug(infostr);
    logger.info('Server ready');
    testNotifier.emit('test-server-ready');
  });
  process.on('exit', function () {
    logger.info('Browser server exiting.');
  });
}
const loggerLaunch = getLogger('launch');
// And now:
start().catch((err) => {
  loggerLaunch.error(err, err);
});

/**
 * @typedef {Server & {
 *   key?: string;
 *   url?: string;
 * }} ExtendedAttributesServer
 */
