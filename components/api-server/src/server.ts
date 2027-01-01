/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { ConfigLike as BoilerConfig, Logger } from '@pryv/boiler';
import type { ValidityVerdict } from 'business/src/acme/certUtils.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
const require = createRequire(import.meta.url);
// Always require application first to be sure boiler is initialized
const { getApplication } = require('api-server/src/application.ts');
const http = require('http');
const https = require('https');
const fs = require('fs');
const { testMessaging } = require('messages');
const { pubsub } = require('messages');
const { getUsersRepository } = require('business/src/users/index.ts');
const { getLogger, getConfig } = require('@pryv/boiler');
const { getAPIVersion } = require('middleware/src/project_version.ts');
const { trustedProxiesSummary } = require('middleware/src/clientIp.ts');
const { WebhooksService } = require('webhooks/src/service.ts');
const { buildHfsIngress } = require('./hfsIngress.ts');
const { buildPreviewsIngress, previewsWorkerRuns } = require('./previewsIngress.ts');
const { usernameInHost } = require('business/src/usernameSubdomains.ts');
const { buildHostedSitesIngress, hostedSitesToServe } = require('./hostedSitesIngress.ts') as typeof import('./hostedSitesIngress.ts');
const { guardIngress } = require('./ingressGuard.ts');
const { applyResponseIdleTimeout, readResponseIdleTimeoutMs } = require('./callLimits.ts');
const { withholdSiteNames } = require('business/src/hostedSites.ts');
const { republishSiteNames } = require('business/src/platformConfig/siteSources.ts');
const { parseAdapterRoutes, checkAdapterRoutesAtBoot, adapterRoutesInputFromConfig } = require('business/src/adapterRoutes.ts');
const { buildAdapterIngress, attachAdapterContinueCheck, adapterAddressingFor } = require('./adapterIngress.ts');
const { getPlatform } = require('platform');
const { checkValidityWindow, clockSkewSecondsFromConfig } = require('business/src/acme/certUtils.ts');
const { loadStoreConfigAndReaders } = require('./storeConfigBoot.ts');
const { isPlatformUnreachable } = require('storages/interfaces/platformStorage/noAnswer.ts');
type ApiSurface = { register: (...args: unknown[]) => void; getMethodKeys?: () => string[] };
type AppInstance = {
  api: ApiSurface;
  systemAPI: ApiSurface;
  expressApp: unknown;
  webhooksService?: unknown;
  initiate (): Promise<unknown>;
  getCustomAuthFunction (from: string): unknown;
  startObservability (): void;
};
type HttpsLike = {
  setSecureContext (opts: HttpsOptions): void;
};
type HttpsOptions = { key: Buffer; cert: Buffer; ca?: Buffer[] };

let app: AppInstance;

/** A failure of the platform store to answer, in a process that may start without it (storages.init). */
function storeDidNotAnswer (err: unknown): boolean {
  return require('storages').platformStoreAtInit().mayNotAnswer === true && isPlatformUnreachable(err);
}

/**
 * Server class for api-server process. To use this, you would:
 *
 *    const server = new Server();
 *    server.start();
 */
class Server {
  logger!: Logger;
  config!: BoilerConfig;
  httpsServer: HttpsLike | undefined;
  #startedWithoutStoreSent = false;

  /**
   * This worker started while the platform store did not answer and left out
   * what needs it (the registration, the hosted sites, the adapter routes):
   * told once to the master, which restarts its workers once the store
   * answers (`bin/master.js`).
   */
  startedWithoutStore (): void {
    if (this.#startedWithoutStoreSent) return;
    this.#startedWithoutStoreSent = true;
    if (typeof process.send === 'function') {
      try { process.send({ type: 'store-down-worker' }); } catch { /* no master */ }
    }
  }

  async start () {
    this.logger = getLogger('server');
    this.logger.debug('start initiated');
    const apiVersion = await getAPIVersion();
    app = getApplication();
    await app.initiate();
    const config = await getConfig();
    this.config = config;
    // setup test notification bus (IPC-based)
    await this.setupTestsNotificationBus();
    // A lazy initialisation of the platform while the routes were set up would
    // have written this core's core-info row with the files' `core.hosting`:
    // written again below, once the rows of this core are loaded.
    const platformEarly = require('platform').platform.initialized === true;
    // The configuration held in the platform store (the platform's rows, then
    // this core's), with the readers set up before it (trusted proxies, access
    // cache, password-check slots), then this core's lockdown: all before any
    // method is registered or served.
    await loadStoreConfigAndReaders({ config, logger: this.logger });
    {
      // A value the boot checks required and deferred to the store's load (platformConfig/deferred.ts).
      const { settleDeferred } = require('business/src/platformConfig/deferred.ts');
      const { loadedState } = require('business/src/platformConfig/index.ts');
      const unmet: string[] = settleDeferred(config, loadedState() != null);
      if (unmet.length > 0) throw new Error('Configuration is invalid: ' + unmet.join('; '));
    }
    await require('business/src/admin/lockdownBoot.ts').runLockdownBoot({ config, logger: this.logger });
    // register API methods
    await this.registerApiMethods();
    // Build the in-process HFS ingress dispatcher. It is built even when no
    // HFS worker is configured: the series paths still match and the
    // upstream answers 502; the auto-derived `features.noHF: true` on
    // /service/info keeps SDKs from making the request in the first
    // place when `cluster.hfsWorkers` is 0.
    //
    // Quick / out-of-the-box path. For long-term high-throughput
    // installs, front master with nginx and let it do the routing:
    // see docs/nginx-ingress-sample.conf.
    const hfsDispatch = buildHfsIngress({
      hfsHost: (config.get('http:ip') as string) || '127.0.0.1',
      hfsPort: (config.get('http:hfsPort') as number) || 4000,
      logger: this.logger
    });
    // Hosted sites answer next (after adapter routes, below): their traffic never reaches HFS or the API
    // middleware. A site of the files that cannot be served (no folder, or its
    // name is a core id or a user's) stops the boot, so this core never
    // advertises it half-way; a site only a row of the platform store gives is
    // left out on this core instead, its name withheld (neither advertised nor
    // taken for a site here: the account that holds it keeps its host).
    const platform = await getPlatform();
    if (platform.registrationDeferred) this.startedWithoutStore();
    if (platformEarly && !platform.registrationDeferred) await platform.registerSelf();
    // The username-rewriter (expressApp.ts) skips the platform's names: keep
    // them current, so a DNS record written on another core is learnt within
    // the interval (unref'd timer, a failed read keeps the previous names).
    if (usernameInHost(config)) platform.startPlatformNamesRefresh();
    // Started while the platform store does not answer (a worker may: see
    // storages.init): the checks that read it cannot run, so the hosted sites
    // and the adapter routes are not served by this worker (never served
    // unchecked); the master restarts its workers once the store answers.
    let served: Awaited<ReturnType<typeof hostedSitesToServe>>;
    try {
      served = await hostedSitesToServe(config, await getUsersRepository(), platform);
    } catch (err) {
      if (!storeDidNotAnswer(err)) throw err;
      this.logger.warn('the hosted site checks need the platform store, which does not answer: no hosted site is served by this worker until it is restarted');
      served = { problems: [], dropped: new Map(), sites: new Map(), guardedSites: new Set() } as unknown as typeof served;
      this.startedWithoutStore();
    }
    if (served.problems.length > 0) {
      throw new Error('Hosted sites cannot be served: ' + served.problems.join('; '));
    }
    for (const [name, problems] of served.dropped) {
      this.logger.error(`hosted site ${name} (platform store) not served on this core, its name not advertised: ${problems.join('; ')}`);
    }
    // This process has judged the sites a row gives (none withheld when none
    // dropped): from here on it advertises what it serves. Its first write of
    // the core-info row (the platform's init) kept the row's names as stored:
    // written again when they differ (a withheld name, a new row site, a
    // stale name, also without a master).
    withholdSiteNames(served.dropped.keys());
    if (!platform.registrationDeferred) {
      try {
        await republishSiteNames(platform, config);
      } catch (err) {
        if (!storeDidNotAnswer(err)) throw err;
        this.startedWithoutStore();
      }
    }
    // The dispatcher logs each site it serves, with the guarded ones marked.
    const sitesDispatch = buildHostedSitesIngress({
      sites: served.sites,
      domain: (config.get('dns:domain') as string) || null,
      dnsLess: config.get('dnsLess:isActive') === true,
      logger: this.logger,
      guardedSites: served.guardedSites
    });
    // Image previews, the same way: `/{user}/previews/events/{id}` (or
    // `/previews/events/{id}` with the username in the host) goes to the previews
    // worker. Not built when the worker is disabled: those URLs then reach
    // express and get its 404.
    const toExpress = app.expressApp;
    // What bin/master.js decided when it forked the previews worker (it hands
    // it to each API worker it forks), else the same reading (`?? true`).
    const previewsDispatch = !previewsWorkerRuns(config)
      ? null
      : buildPreviewsIngress({
        previewsHost: (config.get('http:ip') as string) || '127.0.0.1',
        previewsPort: (config.get('http:previewsPort') as number) || 3001,
        usernameInHost: usernameInHost(config),
        logger: this.logger
      });
    const toPreviews = previewsDispatch == null
      ? toExpress
      : (req: unknown, res: unknown) => previewsDispatch(req, res, toExpress);
    const toHfs = (req: unknown, res: unknown) => hfsDispatch(req, res, toPreviews);
    const toSites = (req: unknown, res: unknown) => sitesDispatch(req as IncomingMessage, res as ServerResponse, toHfs);
    // Adapter routes answer before everything else (Socket.IO's own path
    // aside): `/adapter/<name>/...` on every host goes to the route's sidecar.
    // No core route starts like that, so nothing of the API is shadowed.
    // A route a row of the platform store names without an upstream in this
    // core's files is not served here (left out by parseAdapterRoutes).
    const adapterRoutes = parseAdapterRoutes(config);
    for (const name of adapterRoutesInputFromConfig(config).notServedHere ?? []) {
      this.logger.warn(`adapter route ${name} (platform store) not served on this core: no upstream in this core's files`);
    }
    let toAdapters = toSites;
    let adaptersDispatch: { refuseBeforeContinue: unknown } | null = null;
    let adapterProblems: string[] = [];
    if (adapterRoutes.size > 0) {
      try {
        adapterProblems = await checkAdapterRoutesAtBoot(adapterRoutes, await getUsersRepository());
      } catch (err) {
        if (!storeDidNotAnswer(err)) throw err;
        this.logger.warn('the adapter route check needs the platform store, which does not answer: no adapter route is served by this worker until it is restarted');
        adapterRoutes.clear();
        this.startedWithoutStore();
      }
    }
    if (adapterRoutes.size > 0) {
      // Every route served has its upstream in this core's files: a problem stops the boot.
      if (adapterProblems.length > 0) {
        throw new Error('Adapter routes cannot be served: ' + adapterProblems.join('; '));
      }
      for (const route of adapterRoutes.values()) {
        this.logger.info(`adapter route ${route.name}: ${route.upstream} paths ${route.paths.join(' ')}`);
      }
      // On per-user hosts (`<account>.<dns.domain>`) the ingress names the
      // addressed account to the sidecar (the username rewriter's predicate
      // tells account labels from the platform's own), and answers 421 for an
      // account of another core.
      const dispatch = buildAdapterIngress({ routes: adapterRoutes, logger: this.logger, addressing: adapterAddressingFor(config, this.logger) });
      adaptersDispatch = dispatch;
      toAdapters = (req: unknown, res: unknown) => dispatch(req, res, toSites);
    }
    const requestHandler = guardIngress(toAdapters, this.logger);
    // Setup HTTP and register server; setup Socket.IO.
    let server: { address: () => { address: string; port: number }; listen: (...args: unknown[]) => unknown; once: (event: string, handler: (err?: Error) => void) => unknown; key?: unknown } | null = null;
    const serverInfos: { hostname: string | null } = {
      hostname: null
    };
    if (config.get('http:ssl:backloop.dev')) { // https with backloop.dev certificates (local development)
      // Lazy require: backloop.dev is a devDependency, not installed in
      // production images (Dockerfile does `npm install --omit=dev`).
      // Only load when actually wired into config.
      const recLaOptionsAsync = require('backloop.dev').httpsOptionsAsync;
      await new Promise<void>((resolve, reject) => {
        recLaOptionsAsync((err: Error | null, recLaOptions: HttpsOptions) => {
          if (err) return reject(err);
          server = https.createServer(recLaOptions, requestHandler);
          serverInfos.hostname = 'my-computer.backloop.dev';
          resolve();
        });
      });
      this.logger.info('SSL Mode using backloop.dev certificates');
    } else if (config.get('http:ssl:keyFile')) { // https with local files
      const httpsOptions = buildHttpsOptions(config);
      // Warn only: refusing here would crash-loop the worker.
      const verdict = certValidityVerdict(config, httpsOptions.cert);
      if (verdict != null && !verdict.ok) {
        this.logger.warn('TLS certificate at http.ssl.certFile: ' + verdict.detail);
      }
      const httpsServer = https.createServer(httpsOptions, requestHandler);
      server = httpsServer;
      serverInfos.hostname = 'custom-according-to-your-ssl-cert';
      this.logger.info('SSL Mode using custom certificates');
      // Keep a reference so reloadTls() can hot-swap the SecureContext
      // when the Let's Encrypt orchestrator rotates the cert.
      this.httpsServer = httpsServer;
    } else { // http
      server = http.createServer(requestHandler);
    }
    // A client that stops reading a response must not hold its cursor forever.
    applyResponseIdleTimeout(server as unknown as { setTimeout: (ms: number) => unknown }, readResponseIdleTimeoutMs((key: string) => config.get(key)));
    // An oversize upload to an adapter route is refused before `100 Continue`.
    if (adaptersDispatch != null) attachAdapterContinueCheck(server, adaptersDispatch, this.logger);
    await this.setupSocketIO(server);
    await this.startListen(server!, serverInfos);
    this.logger.info('Server ready. API Version: ' + apiVersion);
    pubsub.status.emit(pubsub.SERVER_READY);
    // Start webhooks service in-process (unless explicitly disabled). Under
    // bin/master.js only the API worker it designates runs it.
    if (config.get('webhooks:inProcess') !== false && process.env.PRYV_WEBHOOKS_WORKER !== '0') {
      await this.startWebhooksService();
    } else if (process.env.PRYV_WEBHOOKS_WORKER !== '0') {
      // The webhooks service runs on its own: the worker that would run it
      // resolves the stored scopes; the service reloads each changed webhook.
      const storageLayer = await require('storage').getStorageLayer();
      const WebhooksRepository = require('business/src/webhooks/repository.ts').default;
      await this.reprepareStoredWebhookScopes(new WebhooksRepository(storageLayer.webhooks, storageLayer.events, storageLayer.accesses), storageLayer);
    }
    // Account auto-deletion sweep: one per core, in the worker that runs the
    // core's background loops. Not in the servers a test suite starts in child
    // processes (PRYV_TEST_ACCOUNT_SWEEP=0 under NODE_ENV=test): their pass
    // would act on the data the tests share at a moment no test controls.
    const { isDesignatedLoopWorker, startAccountAutoDeletionSweep } = require('./methods/helpers/autoDeletionSweep.ts');
    if (isDesignatedLoopWorker()) {
      if (process.env.NODE_ENV === 'test' && process.env.PRYV_TEST_ACCOUNT_SWEEP === '0') {
        this.logger.debug('account auto-deletion sweep not started (PRYV_TEST_ACCOUNT_SWEEP=0)');
      } else {
        try {
          await startAccountAutoDeletionSweep(config);
        } catch (err: unknown) {
          // The API serves without it; nothing is deleted while it is down.
          this.logger.error('account auto-deletion sweep not started: ' + (err instanceof Error ? err.message : String(err)));
        }
      }
      // Storage-size job (account.get storageUsed), same worker.
      try {
        require('./methods/helpers/storageUsedJob.ts').startStorageUsedJob(config);
      } catch (err: unknown) {
        this.logger.error('storage-size job not started: ' + (err instanceof Error ? err.message : String(err)));
      }
    }
    this.logger.debug('start completed');
  }

  /**
   * Requires and registers all API methods.
   */
  async registerApiMethods () {
    await require('./methods/system.ts').default(app.systemAPI, app.api);
    await require('./methods/systemAdmin.ts').default(app.systemAPI);
    await require('./methods/systemAdminRoles.ts').default(app.systemAPI);
    await require('./methods/systemAdminAudit.ts').default(app.systemAPI);
    await require('./methods/systemPlatformConfig.ts').default(app.systemAPI);
    await require('./methods/systemCoreConfig.ts').default(app.systemAPI);
    await require('./methods/systemSsoProviders.ts').default(app.systemAPI);
    await require('./methods/systemAdminOauth.ts').default(app.systemAPI);
    await require('./methods/systemAdminOauthKeys.ts').default(app.systemAPI);
    await require('./methods/systemAdminOps.ts').default(app.systemAPI);
    await require('./methods/systemAdminErasure.ts').default(app.systemAPI);
    await require('./methods/systemManagedStorage.ts').default(app.systemAPI);
    await require('./methods/systemAdminTokens.ts').default(app.systemAPI);
    await require('./methods/utility.ts').default(app.api);
    await require('./methods/auth/login.ts').default(app.api);
    await require('./methods/auth/register.ts').default(app.api);
    await require('./methods/auth/delete.ts').default(app.api);
    await require('./methods/mfa.ts').default(app.api);
    await require('./methods/accesses.ts').default(app.api);
    require('./methods/service.ts').default(app.api);
    await require('./methods/webhooks.ts').default(app.api);
    await require('./methods/shared-secrets.ts').default(app.api);
    await require('./methods/audit.ts').default(app.api);
    await require('./methods/trackingFunctions.ts').default(app.api);
    await require('./methods/account.ts').default(app.api);
    await require('./methods/externalIds.ts').default(app.api);
    await require('./methods/accountAutoDeletion.ts').default(app.api);
    await require('./methods/accountGroupSettings.ts').default(app.api);
    await require('./methods/cmcReach.ts').default(app.api);
    await require('./methods/addressAliases.ts').default(app.api);
    await require('./methods/profile.ts').default(app.api);
    await require('./methods/streams.ts').default(app.api);
    await require('./methods/events.ts').default(app.api);
    await require('./methods/delegations.ts').default(app.api);
    await require('./methods/oauthApps.ts').default(app.api);
    this.logger.debug('api methods registered');
    // Telemetry starts HERE, not in Application.initiate(): the registry is
    // only complete once the lines above have run, and those method ids are
    // the emitter's entire vocabulary. Starting earlier attaches an emitter
    // that knows no method and silently drops every datapoint.
    app.startObservability();
  }

  async setupSocketIO (server: unknown) {
    const api = app.api;
    const customAuthStepFn = app.getCustomAuthFunction('server.js');
    const socketIOsetup = require('./socket-io/index.ts').default;
    await socketIOsetup(server, api, customAuthStepFn);
    this.logger.debug('socket io setup done');
  }

  /**
   * Open http port and listen to incoming connections.
   */
  async startListen (server: { listen: (...args: unknown[]) => unknown; once: (event: string, handler: (err?: Error) => void) => unknown; address: () => { address: string; port: number }; key?: unknown }, info: { hostname?: string | null } = {}) {
    const config = this.config;
    const logger = this.logger;
    const port = config.get('http:port');
    // Fall back to loopback rather than to Node's default, which is every
    // interface: an unset or nulled `http.ip` must not silently publish the
    // API to the network. Mirrors the same guard on the HFS host above.
    const hostname = (config.get('http:ip') as string) || '127.0.0.1';
    // All listen() methods can take a backlog parameter to specify the maximum
    // length of the queue of pending connections. The actual length will be
    // determined by the OS through sysctl config such as tcp_max_syn_backlog
    // and somaxconn on Linux. The default value of this parameter is 511 (not
    // 512).
    const backlog = 511;
    // Start listening on the HTTP port.
    let startFinished = false;
    await new Promise<void>((resolve, reject) => {
      server.listen(port, hostname, backlog, () => {
        if (!startFinished) {
          startFinished = true;
          resolve();
        }
      });
      server.once('error', (err?: Error) => {
        if (!startFinished) {
          startFinished = true;
          console.log(
            'There was an error starting the server in the error listener:',
            err
          );
          reject(err);
        }
      });
    });
    const address = server.address();
    const protocol = server.key == null ? 'http' : 'https';
    const hostnameStr = info.hostname || address.address;
    const serverUrl = protocol + '://' + hostnameStr + ':' + address.port;
    logger.debug('listening on ' + serverUrl);
    logger.info(`Core Server (API module) listening on ${serverUrl}`);
    logger.info(`client address attribution: X-Forwarded-For trusted from ${trustedProxiesSummary()} (http.trustedProxies)`);
    // Warning if ignoring forbidden updates
    if (config.get('updates:ignoreProtectedFields')) {
      logger.warn('Server configuration has "updates.ignoreProtectedFields" set to true: ' +
        'This means updates to protected fields will be ignored and operations will succeed. ' +
        'We recommend turning this off, but please be aware of the implications for your code.');
    }
    // TEST: execute test setup instructions if any
    const instanceTestSetup = config.get('instanceTestSetup') || null; // coerce to null
    if (process.env.NODE_ENV === 'test' && instanceTestSetup !== null) {
      logger.debug('specific test setup ');
      try {
        const testNotifier = await testMessaging.getTestNotifier();
        require('test-helpers').instanceTestSetup.execute(instanceTestSetup, testNotifier);
      } catch (err: unknown) {
        logger.error(err as Error);
        logger.warn('Error executing instance test setup instructions: ' + (err as Error).message);
      }
    }
  }

  /**
   * Sets up the test notification bus (IPC) and hands it to `pubsub`.
   */
  async setupTestsNotificationBus () {
    const testNotifier = await testMessaging.getTestNotifier();
    pubsub.setTestNotifier(testNotifier);
  }

  /**
   * Starts the webhooks service in-process, eliminating the need for a
   * separate webhooks container/process.
   */
  async startWebhooksService () {
    const config = this.config;
    const storage = require('storage');
    const storageLayer = await storage.getStorageLayer();
    const webhooksService = new WebhooksService({
      storage: storageLayer,
      logger: getLogger('webhooks_service'),
      settings: config
    });
    app.webhooksService = webhooksService;
    // Before loading them: a webhook runs on the resolved form of its scopes
    // stored by the version that prepared them.
    await this.reprepareStoredWebhookScopes(webhooksService.repository, storageLayer);
    await webhooksService.start();
    this.logger.info('Webhooks service started in-process');
  }

  /** Resolve the scopes of every stored webhook again; a failure never blocks the start. */
  async reprepareStoredWebhookScopes (repository: unknown, storageLayer: unknown) {
    try {
      const { reprepareStoredWebhookScopes } = require('./methods/helpers/webhookScopes.ts');
      await reprepareStoredWebhookScopes(repository, storageLayer, getLogger('webhooks_service'));
    } catch (err: unknown) {
      this.logger.error('webhook scopes not resolved anew at start: ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  async getUserCount () {
    let numUsers;
    try {
      const usersRepository = await getUsersRepository();
      numUsers = await usersRepository.count();
    } catch (error: unknown) {
      this.logger.error(error as Error, error);
      throw error;
    }
    return numUsers;
  }

  /**
   * Hot-swap the TLS context from the currently-configured cert/key
   * files. Triggered by a `acme:rotate` IPC message from master after
   * the Let's Encrypt orchestrator writes a freshly-renewed cert to
   * disk. No-op when this worker isn't serving HTTPS.
   *
   * Uses https.Server.setSecureContext which takes effect for new TLS
   * handshakes while leaving in-flight connections alone.
   */
  reloadTls () {
    if (this.httpsServer == null) {
      this.logger.debug('reloadTls: no https server in this worker — ignoring');
      return { reloaded: false, reason: 'not-https' };
    }
    try {
      const options = buildHttpsOptions(this.config);
      // Keep the previous context rather than swap in a cert that the local
      // clock says is not (or no longer) valid.
      const verdict = certValidityVerdict(this.config, options.cert);
      if (verdict != null && !verdict.ok) {
        this.logger.error('reloadTls refused: ' + verdict.detail);
        return { reloaded: false, reason: 'validity-' + verdict.reason };
      }
      this.httpsServer.setSecureContext(options);
      this.logger.info('TLS context reloaded from disk');
      return { reloaded: true };
    } catch (err: unknown) {
      this.logger.error('reloadTls failed: ' + (err as Error).message);
      return { reloaded: false, reason: 'error', error: (err as Error).message };
    }
  }
}

/**
 * Read https options off the config's `http.ssl.*` file paths.
 * Reads fresh each call so reloadTls picks up rotated files.
 */
function buildHttpsOptions (config: BoilerConfig): HttpsOptions {
  const options: HttpsOptions = {
    key: fs.readFileSync(config.get('http:ssl:keyFile') as string),
    cert: fs.readFileSync(config.get('http:ssl:certFile') as string)
  };
  if (config.get('http:ssl:caFile')) {
    options.ca = [fs.readFileSync(config.get('http:ssl:caFile') as string)];
  }
  return options;
}

/**
 * Validity-window verdict for the served certificate against the local
 * clock, with `cluster.clockSkewSeconds` of tolerance on notBefore.
 * Null when the check is disabled (`0`).
 */
function certValidityVerdict (config: BoilerConfig, cert: Buffer): ValidityVerdict | null {
  const skewSeconds = clockSkewSecondsFromConfig(config.get('cluster:clockSkewSeconds'));
  if (!(skewSeconds > 0)) return null;
  return checkValidityWindow(cert.toString('utf8'), { skewMs: skewSeconds * 1000 });
}

export default Server;
export { Server };
