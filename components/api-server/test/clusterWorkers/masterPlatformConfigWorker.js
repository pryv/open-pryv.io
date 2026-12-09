/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Child process of the master's platform configuration test ([SYPC28]): runs
 * what bin/master.js runs right after its storages
 * (business/src/platformConfig/master.ts), driven over IPC.
 *
 *   __ready   → report the pid
 *   start     → the storages, then startMasterPlatformConfig (load, poll, boot revision)
 *   get       → config.get(args.path)
 *   reload    → as on the relayed `platform-config:invalidate`
 *   before / after → around a rolling restart of the workers
 *   __shutdown
 */

require('test-helpers/src/api-server-tests-config.ts');

let config = null;
let master = null;

const handlers = {
  async __ready () {
    return { pid: process.pid };
  },
  async start () {
    config = await require('@pryv/boiler').getConfig();
    const storages = require('storages');
    await storages.init(config);
    master = await require('business/src/platformConfig/master.ts').startMasterPlatformConfig({
      config, db: storages.platformDB, logger: { info: () => {}, warn: () => {} }
    });
    return { coreId: String(config.get('core:id') || 'single') };
  },
  async get (args = {}) {
    return { value: config.get(args.path) ?? null };
  },
  async reload () {
    await master.reload();
    return { ok: true };
  },
  async before () {
    await master.beforeWorkersRestart();
    return { ok: true };
  },
  async after () {
    await master.afterWorkersRestart();
    return { ok: true };
  },
  async __shutdown () {
    setImmediate(() => process.exit(0));
    return { ok: true };
  }
};

process.on('message', async (msg) => {
  if (!msg || typeof msg.op !== 'string') return;
  const reply = (body) => {
    try { process.send({ requestId: msg.requestId, ...body }); } catch (_) {}
  };
  const fn = handlers[msg.op];
  if (!fn) return reply({ ok: false, error: 'unknown op: ' + msg.op });
  try {
    reply({ ok: true, result: await fn(msg.args || {}) });
  } catch (err) {
    reply({ ok: false, error: err.message + (err.stack ? '\n' + err.stack : '') });
  }
});

setInterval(() => {}, 60_000).unref();
