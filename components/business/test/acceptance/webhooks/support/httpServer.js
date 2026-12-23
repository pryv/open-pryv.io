/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const EventEmitter = require('events');

class HttpServer extends EventEmitter {
  app;
  server;
  messages;
  metas;
  messageReceived;
  messageCount;
  responseStatus;
  responseDelay;

  constructor (path, statusCode, responseBody, delay) {
    super();
    const app = express();
    this.messages = [];
    this.metas = [];
    this.messageReceived = false;
    this.messageCount = 0;
    this.responseStatus = statusCode || 200;
    this.responseDelay = delay || null;
    const that = this;
    app.use(express.json());
    app.post(path, (req, res) => {
      this.emit('received');
      if (that.responseDelay == null) {
        processMessage.call(that, req, res);
      } else {
        setTimeout(() => {
          processMessage.call(that, req, res);
        }, that.responseDelay);
      }
    });

    function processMessage (req, res) {
      this.messages = this.messages.concat(req.body.messages);
      this.metas = this.metas.concat(req.body.meta);
      this.messageReceived = true;
      this.messageCount++;
      this.emit('responding');
      res.status(this.responseStatus).json(responseBody || { ok: '1' });
    }
    this.app = app;
  }

  /**
   * Without a port, the system picks a free one (read it with `port` or
   * `url()` once listen() resolved): a fixed port collides with another
   * checkout running the same suite on this machine.
   * @param {number} [port]
   * @returns {Promise<void>}
   */
  async listen (port) {
    // express's app.listen() returns the http.Server SYNCHRONOUSLY; it
    // may not be actively listening yet. Wait for the 'listening' event
    // (or surface 'error' like EADDRINUSE immediately) so callers can
    // POST to the URL right after listen() resolves.
    // Bound to 127.0.0.1, the address url() gives: with no host Node binds
    // `::`, and on macOS another process bound to 127.0.0.1 on the same port
    // coexists and gets the connections (in full runs, next to the servers of
    // earlier suites), so the webhook under test reached a foreign server.
    await new Promise((resolve, reject) => {
      this.server = this.app.listen(port ?? 0, '127.0.0.1', (err) => {
        if (err) reject(err);
        else resolve();
      });
      this.server.once('error', reject);
    });
  }

  /**
   * @returns {number} the port bound by listen()
   */
  get port () {
    return this.server.address().port;
  }

  /**
   * @param {string} path
   * @returns {string} the local URL of `path` on this server
   */
  url (path) {
    return 'http://127.0.0.1:' + this.port + path;
  }

  /**
   * @returns {string[]}
   */
  getMessages () {
    return this.messages;
  }

  /**
   * @returns {object[]} the `meta` objects of the received bodies
   */
  getMetas () {
    return this.metas;
  }

  /**
   * @returns {boolean}
   */
  isMessageReceived () {
    return this.messageReceived;
  }

  /**
   * @returns {void}
   */
  resetMessageReceived () {
    this.messageReceived = false;
  }

  /**
   * @returns {number}
   */
  getMessageCount () {
    return this.messageCount;
  }

  /**
   * @param {number} newStatus
   * @returns {void}
   */
  setResponseStatus (newStatus) {
    this.responseStatus = newStatus;
  }

  /**
   * @param {number} delay
   * @returns {void}
   */
  setResponseDelay (delay) {
    this.responseDelay = delay;
  }

  /**
   * @returns {Promise<any>}
   */
  async close () {
    if (this.server == null) { return; }
    await new Promise((resolve) => this.server.close(() => resolve()));
  }
}
export default HttpServer;
