/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const EventEmitter = require('events');
const express = require('express');

/*
 * Local HTTP server answering every method on `path` with `statusCode`
 * (default 200) and `responseBody` (default `{ ok: '1' }`), e.g. to stand in
 * for a remote /service/info. The body of the last POST is kept as the last
 * report and announced with a 'report_received' event.
 */
class HttpServer extends EventEmitter {
  app;

  server;

  responseStatus;

  lastReport;
  constructor (path, statusCode, responseBody) {
    super();
    const app = express();
    this.responseStatus = statusCode || 200;
    app.use(express.json());
    app.all(path, (req, res) => {
      res.status(this.responseStatus).json(responseBody || { ok: '1' });
      if (req.method === 'POST') {
        this.lastReport = req.body;
        this.emit('report_received');
      }
    });
    this.app = app;
  }

  /**
   * @param {number} [port] the system picks a free one when absent
   * @returns {Promise<void>}
   */
  async listen (port) {
    // express's app.listen() returns the http.Server SYNCHRONOUSLY; it
    // may not be actively listening yet. Wait for 'listening' (or
    // surface 'error' like EADDRINUSE) before resolving so callers can
    // POST to the URL right after.
    await new Promise((resolve, reject) => {
      this.server = this.app.listen(port ?? 0, (err) => {
        if (err) reject(err);
        else resolve();
      });
      this.server.once('error', reject);
    });
  }

  /**
   * @returns {Promise<void>}
   */
  async close () {
    await new Promise((resolve) => this.server.close(() => resolve()));
  }

  /**
   * @returns {any}
   */
  getLastReport () {
    return this.lastReport;
  }
}
export default HttpServer;
