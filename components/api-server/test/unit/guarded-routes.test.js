/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const { withRouteGuard } = require('../../src/routes/guardedRoutes.ts');

describe('[GRTE] withRouteGuard', function () {
  function fakeApp () {
    const calls = [];
    const app = {
      settings: { 'trust proxy': 'loopback' },
      calls
    };
    for (const verb of ['get', 'post', 'put', 'delete', 'patch', 'all']) {
      app[verb] = function (path, ...handlers) {
        if (verb === 'get' && handlers.length === 0) return this.settings[path];
        calls.push({ verb, path, handlers, self: this });
        return this;
      };
    }
    app.use = function (...args) { calls.push({ verb: 'use', args, self: this }); return this; };
    app.route = function (path) { calls.push({ verb: 'route', path, self: this }); return { path }; };
    return app;
  }
  const guard = function guard (req, res, next) { next(); };
  const h1 = () => {};
  const h2 = () => {};

  it('[GRTE1] puts the guard first on every route of every verb, with several handlers and an array of paths', function () {
    const app = fakeApp();
    const guarded = withRouteGuard(app, guard);
    for (const verb of ['get', 'post', 'put', 'delete', 'patch', 'all']) guarded[verb](['/a', '/b'], h1, h2);
    assert.equal(app.calls.length, 6);
    for (const call of app.calls) {
      assert.deepEqual(call.path, ['/a', '/b']);
      assert.deepEqual(call.handlers, [guard, h1, h2], call.verb);
      assert.equal(call.self, app, 'registered on the app itself');
    }
  });

  it('[GRTE2] leaves the settings read, `use`, `route` and other properties untouched', function () {
    const app = fakeApp();
    const guarded = withRouteGuard(app, guard);
    assert.equal(guarded.get('trust proxy'), 'loopback');
    guarded.use('/x', h1);
    assert.deepEqual(app.calls[0].args, ['/x', h1]);
    assert.deepEqual(guarded.route('/y'), { path: '/y' });
    assert.equal(guarded.settings, app.settings);
    assert.equal(app.calls.length, 2, 'no route registered with the guard');
  });

  it('[GRTE3] chains like the app: a registration returns the guarded view', function () {
    const app = fakeApp();
    const guarded = withRouteGuard(app, guard);
    assert.equal(guarded.post('/a', h1), guarded);
    guarded.post('/b', h1).put('/c', h2);
    assert.deepEqual(app.calls.map((c) => c.handlers[0]), [guard, guard, guard]);
  });
});
