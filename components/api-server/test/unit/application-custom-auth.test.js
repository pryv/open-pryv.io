/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getApplication } from '../../src/application.ts';

describe('[GCAF] the custom auth step of the application', function () {
  let dir;

  before(function () {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcaf-'));
  });

  after(function () {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** An application object reading `values` as its configuration, the shared one left untouched. */
  function applicationWith (values) {
    const application = Object.create(Object.getPrototypeOf(getApplication()));
    application.customAuthStepLoaded = false;
    application.customAuthStepFn = null;
    application.config = { get: (key) => values[key] };
    return application;
  }

  it('[GCAF1] none configured and none in the default folder: null, as documented', function () {
    const application = applicationWith({ 'customExtensions:defaultFolder': dir });
    assert.strictEqual(application.getCustomAuthFunction('test'), null);
  });

  it('[GCAF2] one in the default folder: that function', function () {
    const sub = fs.mkdtempSync(path.join(dir, 'with-'));
    fs.writeFileSync(path.join(sub, 'customAuthStepFn.js'), 'module.exports = function customAuthStep (context, callback) { callback(); };\n');
    const application = applicationWith({ 'customExtensions:defaultFolder': sub });
    const fn = application.getCustomAuthFunction('test');
    assert.strictEqual(typeof fn, 'function');
    assert.strictEqual(fn.name, 'customAuthStep');
  });
});
