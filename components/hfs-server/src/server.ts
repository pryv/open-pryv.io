/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { ConfigLike } from '@pryv/boiler';
import type { Application as ExpressApp, Request, Response, NextFunction } from 'express';
import type { Server as HttpServer } from 'node:http';
const require = createRequire(import.meta.url);

const http = require('http');
const express = require('express');
const util = require('util');
const middleware = require('middleware');
const { hostToPath } = require('./hostToPath.ts');
const { configureTrustedProxies, expressTrustProxy } = require('middleware/src/clientIp.ts');
const errorsMiddleware = require('./middleware/errors.ts').default;
const controllerFactory = require('./web/controller.ts').default;
const getAuth = require('middleware/src/getAuth.ts').default;
const errorsFactory = require('errors').factory;
const { loneSurrogatePath, loneSurrogateMessage } = require('utils').loneSurrogates;
const KEY_IP = 'http:ip';
const KEY_PORT = 'http:hfsPort';
const { getConfig, getLogger } = require('@pryv/boiler');

interface LoggerLike {
  info: (msg: string) => void;
  debug: (msg: string) => void;
  error: (msg: string) => void;
  getLogger: (name: string) => LoggerLike;
}

/**
 * HTTP server responsible for the REST api that the HFS server exposes.
 */
class Server {
  // Server settings.

  config: ConfigLike;
  // The express application.

  expressApp!: ExpressApp;
  // base url for any access to this server.

  baseUrl!: string;
  /**
   * http server object
   */
  server!: HttpServer;
  // Logger used here.

  logger: LoggerLike;

  errorLogger: LoggerLike;
  // Web request context

  context: unknown;
  constructor (config: ConfigLike, context: unknown) {
    this.logger = getLogger('server');
    this.errorLogger = this.logger.getLogger('errors');
    this.config = config;
    this.context = context;
    this.logger.info('constructed.');
  }

  /**
   * Starts the HTTP server; resolves once it listens on `http.ip` /
   * `http.hfsPort`, rejects when it cannot listen (e.g. `EADDRINUSE`).
   */
  async start () {
    await getConfig(); // makes sure config is loaded
    const ip = this.config.get(KEY_IP);
    const port = this.config.get(KEY_PORT);
    this.baseUrl = `http://${ip}:${port}/`;
    this.logger.info('starting... on port: ' + port);
    this.logger.debug('starting on: ' + this.baseUrl);
    const app = await this.setupExpress();
    this.expressApp = app;
    const server = (this.server = http.createServer(app));
    // A listen failure is an 'error' event, not a callback argument: without
    // this listener it would be thrown as an unhandled event and never reach
    // the caller.
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, ip, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    return this.logStarted(undefined);
  }

  /** Logs that the server has started.
   */
  logStarted<T> (arg: T): T {
    const addr = this.server.address() as { address: string; port: number };
    this.logger.info(`started. (http://${addr.address}:${addr.port})`);
    // passthrough of our single argument
    return arg;
  }

  /**
   * Stops a running server instance; resolves once it is closed.
   */
  async stop () {
    const server = this.server;
    this.logger.info('stopping...');
    const serverClose = util.promisify(server.close).bind(server);
    return serverClose();
  }

  /**
   * Sets up the express application, injecting middleware and configuring the
   * instance.
   *
   */
  async setupExpress () {
    const logger = this.logger;
    const config = this.config;
    const app = express();
    // Same trusted proxies as the API server: the core's HFS dispatcher reaches
    // this worker over loopback with the resolved client in X-Forwarded-For.
    configureTrustedProxies(config.get('http:trustedProxies') as string[] | undefined);
    app.set('trust proxy', expressTrustProxy);
    app.set('query parser', middleware.queryParser);
    app.disable('x-powered-by');
    app.use(middleware.noSniff);
    app.use(hostToPath(config));
    app.use(middleware.requestTrace(express, logger));
    // Before the body parser: the answers to its errors carry the CORS, Vary
    // and cache headers too.
    app.use(await middleware.commonHeaders());
    // A query string beyond the parser's limits is refused here (400).
    app.use(middleware.refuseInvalidQuery);
    // 50 MB when the setting is absent or not a positive number (an invalid
    // limit string would make express.json throw).
    const maxSizeMb = Number(config.get('uploads:maxSizeMb'));
    app.use(express.json({ limit: (Number.isFinite(maxSizeMb) && maxSizeMb > 0 ? maxSizeMb : 50) + 'mb' }));
    app.use(middleware.override);
    // The series bodies do not go through the API server's call dispatcher:
    // the same input check it applies to every method call.
    app.use(refuseLoneSurrogates);
    app.all('/*', getAuth);
    this.defineApplication(app);
    app.use(middleware.notFound);
    app.use(errorsMiddleware(this.errorLogger));
    return app;
  }

  /** Defines all the routes that we serve from this server.
   */
  defineApplication (app: ExpressApp) {
    const ctx = this.context;
    const c = controllerFactory(ctx);
    app.get('/system/status', systemStatus);
    app.post('/:user_name/events/:event_id/series', c.storeSeriesData);
    app.post('/:user_name/series/batch', c.storeSeriesBatch);
    app.get('/:user_name/events/:event_id/series', c.querySeriesData);
  }
}
/** 400 invalid-parameters-format for a body or query holding a lone UTF-16 surrogate. */
function refuseLoneSurrogates (req: Request, _res: Response, next: NextFunction) {
  const path = loneSurrogatePath(req.body) ?? loneSurrogatePath(req.query);
  if (path != null) return next(errorsFactory.invalidParametersFormat(loneSurrogateMessage(path)));
  next();
}

/** GET /system/status - Answers the caller with a status of the application.
 * This call should eventually permit health checks for this subsystem.
 */
function systemStatus (_req: Request, res: Response) {
  res.status(200).json({
    status: 'ok'
  });
}
export default Server;
export { Server };
