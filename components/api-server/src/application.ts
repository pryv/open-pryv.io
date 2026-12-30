/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { ConfigLike as BoilerConfig, Logger } from '@pryv/boiler';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = require('path').dirname(__filename);

// A central registry for singletons and configuration-type instances; pass this
// to your code to give it access to app setup.

const path = require('path');
const { setTimeout } = require('timers/promises');

require('@pryv/boiler').init({
  appName: 'api-server',
  baseFilesDir: path.resolve(__dirname, '../../../'),
  baseConfigDir: path.resolve(__dirname, '../../../config/'),
  extraConfigs: [
    {
      scope: 'serviceInfo',
      key: 'service',
      urlFromKey: 'serviceInfoUrl'
    },
    {
      scope: 'default-paths',
      file: path.resolve(__dirname, '../../../config/plugins/paths-config.js')
    },
    {
      pluginAsync: require('../../../config/plugins/systemStreams')
    },
    {
      plugin: require('../../../config/plugins/core-identity')
    },
    {
      plugin: require('../../../config/plugins/public-url')
    },
    {
      scope: 'default-audit-path',
      file: path.resolve(__dirname, '../../../config/plugins/default-path.js')
    },
    {
      // pluginAsync (not plugin) so it runs AFTER `serviceInfoUrl` has been
      // fetched and `service.*` populated; otherwise the required-fields
      // check fires against an empty `service` scope.
      pluginAsync: require('../../../config/plugins/config-validation')
    },
    {
      plugin: {
        load: async () => {
          // this is not a plugin, but a way to ensure some component are initialized after config
          // @sgoumaz - should we promote this pattern for all singletons that need to be initialized ?
          const accountStreams = require('business/src/system-streams/index.ts');
          await accountStreams.init();
        }
      }
    }
  ],
  // The platform configuration's boot cache, before the logger and the storages (platformConfig/bootCache.ts).
  lateSync: [(c: unknown) => { require('business/src/platformConfig/bootCache.ts').loadBootCache(c); }]
});

const storage = require('storage');
const API = require('./API.ts').default;
const expressAppInit = require('./expressApp.ts').default;
const middleware = require('middleware');
const errorsMiddlewareMod = require('./middleware/errors.ts').default;

const { getConfig, getLogger } = require('@pryv/boiler');
const logger = getLogger('application');
const userLocalDirectory = require('storage').userLocalDirectory;

const { ExtensionLoader } = require('utils').extension;

const { getAPIVersion } = require('middleware/src/project_version.ts');
const { tracingMiddleware } = require('tracing');

logger.debug('Loading app');

/** Only the surface Application itself calls; the rest stays opaque here. */
type APIInstance = { getMethodKeys: () => string[] };
type Database = unknown;
type StorageLayer = { connection: Database };
type ExpressApp = {
  use: (...args: unknown[]) => unknown;
  _router?: { stack: ExpressLayer[] };
};
type ExpressRoute = { stack: Array<{ handle: { name: string } & ((req: unknown, res: unknown, next: () => void) => void) }>; methods: Record<string, unknown>; path: string };
type ExpressLayer = { route?: ExpressRoute; name?: string; handle?: { stack: Array<{ route?: ExpressRoute }> } };
type CustomAuthFn = unknown;

/**
 * Application is a grab bag of singletons / system services with not many
 * methods of its own. It is the type-safe version of DI.
 */
class Application {
  // new config
  config!: BoilerConfig;
  logging!: Logger; // set during initiate()

  initalized: boolean;
  initializing: boolean;

  /**
   * Normal user API
   */
  api!: APIInstance;
  /**
   * API for system routes.
   */
  systemAPI!: APIInstance;

  database!: Database;

  /**
   * Storage subsystem
   */
  storageLayer!: StorageLayer;

  expressApp!: ExpressApp;

  /** Set during initiate(); reported as the telemetry service version. */
  apiVersion!: string;

  isAuditActive: boolean;

  constructor () {
    this.initalized = false;
    this.isAuditActive = false;
    this.initializing = false;
  }

  async initiate () {
    while (this.initializing) {
      await setTimeout(50);
    }
    if (this.initalized) {
      logger.debug('App was already initialized, skipping');
      return this;
    }
    this.initializing = true;
    this.produceLogSubsystem();
    logger.debug('Init started');
    this.config = await getConfig();
    this.isAuditActive = this.config.get('audit:active') as boolean;
    await userLocalDirectory.init();
    await require('storages').init(this.config);
    if (this.isAuditActive) {
      const audit = require('audit').default;
      await audit.init();
    }
    this.api = new API();
    this.systemAPI = new API();
    this.storageLayer = await storage.getStorageLayer();
    this.database = this.storageLayer.connection;
    await this.createExpressApp();
    const apiVersion = await getAPIVersion();
    const hostname = require('os').hostname();
    this.expressApp.use(tracingMiddleware('express1', {
      apiVersion,
      hostname
    }));
    await this.initiateRoutes();
    this.expressApp.use(middleware.notFound);
    const errorsMiddleware = errorsMiddlewareMod(this.logging);
    this.expressApp.use(errorsMiddleware);
    this.apiVersion = apiVersion;
    logger.debug('Init done');
    this.initalized = true;
    if (this.config.get('showRoutes')) { this.helperShowRoutes(); }
    this.initializing = false;
    return this;
  }

  /**
   * Attach the telemetry emitter, if the operator enabled observability.
   *
   * ⚠ Call this only AFTER the API method modules have registered (see
   * Server.registerApiMethods). The vocabulary handed over is the union of
   * both API registries, and it IS the emitter's allow-list: attach it too
   * early and every datapoint is refused as an unknown method id, which
   * looks like working telemetry and reports nothing. Failure here is
   * logged and ignored: telemetry never prevents a worker from serving.
   */
  startObservability () {
    try {
      const { startFromEnv } = require('business/src/observability/startup.ts');
      const methodIds = this.api.getMethodKeys().concat(this.systemAPI.getMethodKeys());
      const result = startFromEnv({ methodIds, serviceVersion: this.apiVersion, logger });
      if (result.activated) {
        const { onWorkerStop } = require('./workerStop.ts');
        const observability = require('business/src/observability/index.ts');
        // What is aggregated since the last send goes out before the worker ends.
        onWorkerStop('telemetry', () => observability.shutdown());
        logger.info('observability: telemetry emitter active (' + methodIds.length + ' methods)');
      } else {
        logger.debug('observability: inactive (' + result.reason + ')');
      }
    } catch (err) {
      logger.warn('observability: emitter failed to start: ' + (err as Error).message);
    }
  }

  /**
   * Prints every registered route with its method id (`showRoutes` setting).
   */
  helperShowRoutes () {
    const routes: Array<{ methodId: string | undefined; path: string; method: string }> = [];
    function addRoute (route: ExpressRoute | undefined) {
      if (route) {
        let methodId: string | undefined;
        for (const layer of route.stack) {
          if (layer.handle.name === 'setMethodId') {
            const fakeReq: { context?: { methodId?: string } } = {};
            layer.handle(fakeReq, null, function () { });
            methodId = fakeReq.context?.methodId;
          }
        }
        let keys = Object.keys(route.methods);
        if (keys.length > 1) { keys = ['all']; }
        routes.push({ methodId, path: route.path, method: keys[0] });
      }
    }

    this.expressApp._router!.stack.forEach(function (middleware: ExpressLayer) {
      if (middleware.route) {
        // routes registered directly on the app
        addRoute(middleware.route);
      } else if (middleware.name === 'router') {
        // router middleware
        middleware.handle!.stack.forEach((h: { route?: ExpressRoute }) => addRoute(h.route));
      }
    });
    console.log(routes);
  }

  async createExpressApp () {
    this.expressApp = await expressAppInit(this.logging);
  }

  async initiateRoutes () {
    // Register routes: always available (register functionality is built-in)
    require('./routes/register.ts').default(this.expressApp, this);
    // The access-request routes answer without the API call dispatcher, which
    // checks the parameters of every method call: each of them gets the same
    // lone-surrogate check first (they take no credential but the request key,
    // and already check the body's shape before looking the key up).
    // reg/records.ts checks after its admin-key check; reg/apps.ts and
    // reg/legacy.ts read no body, and a query string cannot carry one.
    const { withRouteGuard } = require('./routes/guardedRoutes.ts');
    require('./routes/reg/access.ts').default(withRouteGuard(this.expressApp, require('middleware').refuseLoneSurrogates), this);
    require('./routes/reg/records.ts').default(this.expressApp, this);
    require('./routes/reg/apps.ts').default(this.expressApp, this);
    require('./routes/reg/legacy.ts').default(this.expressApp, this);
    // External ids: the core lookup (the account routes come with account.ts).
    require('./routes/externalIds.ts').lookupRoute(this.expressApp, this);

    // OAuth2 component: discovery doc + /oauth2/{authorize,authorize/accept,token}.
    // Mount path delegates to the dedicated wiring module which builds
    // the resolveUser + createAccess callbacks from this app's
    // MethodContext + api method registry.
    require('./routes/oauth2.ts').default(this.expressApp, this);

    // Third-party sign-in (OIDC relying party). Soft-degrades to a no-op when
    // `sso:enabled` is false (the default) or no provider is configured, so a
    // stock deployment mounts nothing. Registered here, near the oauth2 mount,
    // so the root-level /auth/sso/* routes bind before the per-user /:username
    // routes are considered.
    require('./routes/sso.ts').default(this.expressApp, this);

    // Account deletion, registration, system and root routes MUST come before
    // the per-user routes below.
    require('./routes/auth/delete.ts').default(this.expressApp, this);
    require('./routes/auth/register.ts').default(this.expressApp, this);

    require('./routes/system.ts').default(this.expressApp, this);
    require('./routes/root.ts').default(this.expressApp, this);

    require('./routes/accesses.ts').default(this.expressApp, this);
    require('./routes/delegations.ts').default(this.expressApp, this);
    require('./routes/oauthApps.ts').default(this.expressApp, this);
    require('./routes/account.ts').default(this.expressApp, this);
    require('./routes/externalIds.ts').default(this.expressApp, this);
    require('./routes/accountAutoDeletion.ts').default(this.expressApp, this);
    require('./routes/accountGroupSettings.ts').default(this.expressApp, this);
    require('./routes/cmcReach.ts').default(this.expressApp, this);
    require('./routes/addressAliases.ts').default(this.expressApp, this);
    require('./routes/auth/login.ts').default(this.expressApp, this);
    require('./routes/mfa.ts').default(this.expressApp, this);
    await require('./routes/events.ts').default(this.expressApp, this);
    require('./routes/profile.ts').default(this.expressApp, this);
    require('./routes/service.ts').default(this.expressApp, this);
    require('./routes/streams.ts').default(this.expressApp, this);

    require('./routes/webhooks.ts').default(this.expressApp, this);
    require('./routes/shared-secrets.ts').default(this.expressApp, this);
    require('./routes/audit.ts').default(this.expressApp, this);
  }

  produceLogSubsystem () {
    this.logging = getLogger('Application');
  }

  customAuthStepLoaded = false;
  customAuthStepFn: CustomAuthFn = null;

  /**
   * Returns the custom auth function if one was configured. Otherwise returns
   * null.
   */
  getCustomAuthFunction (from: string) {
    if (!this.customAuthStepLoaded) {
      this.customAuthStepFn = this.loadCustomExtension();
      this.customAuthStepLoaded = true;
    }
    logger.debug('getCustomAuth from: ' + from + ' => ' + (this.customAuthStepFn != null));
    return this.customAuthStepFn;
  }

  loadCustomExtension () {
    const defaultFolder = this.config.get('customExtensions:defaultFolder') as string;
    const name = 'customAuthStepFn';
    const customAuthStepFnPath = this.config.get('customExtensions:customAuthStepFn') as string | undefined;

    const loader = new ExtensionLoader(defaultFolder);

    let customAuthStep: { fn: CustomAuthFn } | null = null;
    if (customAuthStepFnPath) {
      logger.debug('Loading CustomAuthStepFn from ' + customAuthStepFnPath);
      customAuthStep = loader.loadFrom(customAuthStepFnPath);
    } else {
      // assert: no path was configured in configuration file, try loading from
      // default location:
      logger.debug('Trying to load CustomAuthStepFn from ' +
        defaultFolder +
        '/' +
        name +
        '.js');
      customAuthStep = loader.load(name);
    }
    if (customAuthStep) {
      logger.debug('Loaded CustomAuthStepFn');
      return customAuthStep.fn;
    }
    logger.debug('No CustomAuthStepFn');
    return null;
  }
}

let app: Application | undefined;
/**
 * get Application Singleton
 * @param forceNewApp - In TEST mode only, return a new Application for fixtures and mocks
 */
function getApplication (forceNewApp?: boolean) {
  if (forceNewApp || !app) {
    app = new Application();
  }
  return app;
}

export { getApplication };
