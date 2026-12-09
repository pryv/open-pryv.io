/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * PasswordResetRequests conformance test suite.
 * Tests: generate -> get -> destroy flow, clearAll.
 *
 * @param {Function} getStore - function returning an initialized PasswordResetRequests instance
 * @param {Function} cleanupFn - function(callback) called after tests for cleanup
 */
export default function conformanceTests (getStore, cleanupFn) {
  const assert = require('node:assert');
  const { validatePasswordResetRequests, hashResetToken } = require('../PasswordResetRequests.ts');

  describe('PasswordResetRequests conformance', () => {
    let store;

    before(() => {
      store = getStore();
    });

    after((done) => {
      if (cleanupFn) return cleanupFn(done);
      done();
    });

    it('[PR01] must pass validatePasswordResetRequests', () => {
      validatePasswordResetRequests(store);
    });

    let resetId;
    const username = 'test-user-reset';

    it('[PR02] generate() must create a reset request and return its id', (done) => {
      store.generate(username, (err, id) => {
        if (err) return done(err);
        assert.ok(id, 'must return a reset request id');
        resetId = id;
        done();
      });
    });

    it('[PR03] get() must return the reset request', (done) => {
      store.get(resetId, username, (err, request) => {
        if (err) return done(err);
        assert.ok(request, 'must return the reset request');
        assert.strictEqual(request.username, username);
        done();
      });
    });

    it('[PR04] get() must return null for non-existent request', (done) => {
      store.get('non-existent-id', username, (err, request) => {
        if (err) return done(err);
        assert.strictEqual(request, null);
        done();
      });
    });

    it('[PR05] get() must return null for wrong username', (done) => {
      store.get(resetId, 'wrong-user', (err, request) => {
        if (err) return done(err);
        assert.strictEqual(request, null);
        done();
      });
    });

    it('[PR06] destroy() must remove the reset request', (done) => {
      store.destroy(resetId, username, (err) => {
        if (err) return done(err);
        store.get(resetId, username, (err2, request) => {
          if (err2) return done(err2);
          assert.strictEqual(request, null);
          done();
        });
      });
    });

    it('[PR07] clearAll() must remove all reset requests', (done) => {
      store.generate('user1', (err) => {
        if (err) return done(err);
        store.generate('user2', (err2) => {
          if (err2) return done(err2);
          store.clearAll((err3) => {
            if (err3) return done(err3);
            done();
          });
        });
      });
    });

    // Pins the PostgreSQL engine (concurrent transactions); the SQLite engine
    // runs every write under one lock, so it passes there by construction.
    it('[PRGC1] concurrent generate() calls for one username leave exactly one live request (an engine whose writes run one at a time passes by construction)', async () => {
      const name = 'test-user-reset-concurrent';
      const generate = () => new Promise((resolve, reject) => {
        store.generate(name, (err, token) => err ? reject(err) : resolve(token));
      });
      const get = (token) => new Promise((resolve, reject) => {
        store.get(token, name, (err, request) => err ? reject(err) : resolve(request));
      });
      for (let round = 0; round < 5; round++) {
        const tokens = await Promise.all(Array.from({ length: 10 }, generate));
        const live = (await Promise.all(tokens.map(get))).filter((r) => r != null);
        assert.strictEqual(live.length, 1, `round ${round}: ${live.length} live requests out of ${tokens.length}`);
      }
      await new Promise((resolve, reject) => store.destroyAllForUser(name, (err) => err ? reject(err) : resolve()));
    });

    describe('migration methods', () => {
      it('[PR08] exportAll() must return all raw documents', (done) => {
        store.generate('export-user', (err) => {
          if (err) return done(err);
          store.exportAll((err2, docs) => {
            if (err2) return done(err2);
            assert.ok(Array.isArray(docs));
            assert.ok(docs.length >= 1);
            store.clearAll(done);
          });
        });
      });

      it('[PR09] importAll() must insert raw documents', (done) => {
        const items = [
          { _id: hashResetToken('import-reset-1'), username: 'imported-user', expires: new Date(Date.now() + 3600000) }
        ];
        store.importAll(items, (err) => {
          if (err) return done(err);
          store.get('import-reset-1', 'imported-user', (err2, request) => {
            if (err2) return done(err2);
            assert.ok(request);
            assert.strictEqual(request.username, 'imported-user');
            store.clearAll(done);
          });
        });
      });

      it('[PRIM1] importAll() accepts `expires` in milliseconds and as an ISO string', (done) => {
        const expires = Date.now() + 3600000;
        const items = [
          { _id: hashResetToken('import-reset-ms'), username: 'imported-ms', expires },
          { _id: hashResetToken('import-reset-iso'), username: 'imported-iso', expires: new Date(expires).toISOString() }
        ];
        store.importAll(items, (err) => {
          if (err) return done(err);
          store.exportAll((err2, docs) => {
            if (err2) return done(err2);
            for (const item of items) {
              const doc = docs.find((d) => d._id === item._id);
              assert.ok(doc, item.username);
              assert.strictEqual(new Date(doc.expires).getTime(), expires, item.username);
            }
            store.get('import-reset-iso', 'imported-iso', (err3, request) => {
              if (err3) return done(err3);
              assert.ok(request, 'the ISO-dated request is live');
              store.clearAll(done);
            });
          });
        });
      });

      it('[PR10] importAll() with empty array must be a no-op', (done) => {
        store.importAll([], (err) => {
          if (err) return done(err);
          done();
        });
      });
    });
  });
}
