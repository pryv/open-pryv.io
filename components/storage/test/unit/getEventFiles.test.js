/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
/* global it, describe, before, after */

const assert = require('node:assert');
const { setTimeout } = require('timers/promises');
const { injectTestConfigSnapshot } = require('test-helpers/src/withInjectedConfig.ts');

const here = path.dirname(fileURLToPath(import.meta.url));
const stubPath = path.resolve(here, '../support/stubEventFiles.cjs');
const modulePath = require.resolve('storage/src/eventFiles/getEventFiles.ts');

let loads = 0;
/** A fresh copy of the module, so its singleton starts empty. */
async function freshGetEventFiles () {
  const url = 'file://' + modulePath + '?fresh-' + (++loads);
  return (await import(url)).getEventFiles;
}

describe('[GEFI] getEventFiles singleton', function () {
  let restore;
  before(function () {
    restore = injectTestConfigSnapshot({ eventFiles: { engine: { modulePath: stubPath } } });
  });
  after(function () {
    restore();
    delete globalThis.__stubEventFilesInit;
  });

  it('[GEF1] a caller arriving during init gets the same instance, once initialised', async function () {
    const getEventFiles = await freshGetEventFiles();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let inits = 0;
    globalThis.__stubEventFilesInit = async () => { inits++; await gate; };

    const started = () => inits > 0;
    const first = getEventFiles();
    for (let i = 0; i < 100 && !started(); i++) await setTimeout(5);
    assert.strictEqual(inits, 1, 'first init started');
    let secondInitialisedOnResolve = null;
    const second = getEventFiles().then((ef) => { secondInitialisedOnResolve = ef.initialized; return ef; });
    await setTimeout(20);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.strictEqual(secondInitialisedOnResolve, true, 'second caller must not get an uninitialised store');
    assert.strictEqual(a, b, 'one instance');
    assert.strictEqual(inits, 1, 'init ran once');
  });

  it('[GEF2] a failed init is not cached: the next call tries again', async function () {
    const getEventFiles = await freshGetEventFiles();
    let fail = true;
    globalThis.__stubEventFilesInit = async () => {
      if (fail) throw new Error('transient init failure');
    };
    await assert.rejects(getEventFiles(), /transient init failure/);
    fail = false;
    const ef = await getEventFiles();
    assert.strictEqual(ef.initialized, true, 'the store returned after a failure must be initialised');
  });
});
