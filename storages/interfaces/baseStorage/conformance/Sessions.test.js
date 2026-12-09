/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Sessions conformance test suite.
 * Tests: generate -> get -> touch -> destroy flow, getMatching, clearAll.
 *
 * @param {Function} getSessions - function returning an initialized Sessions instance
 * @param {Function} cleanupFn - function(callback) called after tests for cleanup
 */
export default function conformanceTests (getSessions, cleanupFn) {
  const assert = require('node:assert');
  const { validateSessions } = require('../Sessions.ts');

  describe('Sessions conformance', () => {
    let sessions;

    before(() => {
      sessions = getSessions();
    });

    after((done) => {
      if (cleanupFn) return cleanupFn(done);
      done();
    });

    it('[SE01] must pass validateSessions', () => {
      validateSessions(sessions);
    });

    let sessionId;

    it('[SE02] generate() must create a session and return its id', (done) => {
      sessions.generate({ username: 'testuser' }, null, (err, id) => {
        if (err) return done(err);
        assert.ok(id, 'must return a session id');
        sessionId = id;
        done();
      });
    });

    it('[SE03] get() must return session data', (done) => {
      sessions.get(sessionId, (err, data) => {
        if (err) return done(err);
        assert.ok(data, 'must return session data');
        assert.strictEqual(data.username, 'testuser');
        done();
      });
    });

    it('[SE04] get() must return null for non-existent session', (done) => {
      sessions.get('non-existent-id', (err, data) => {
        if (err) return done(err);
        assert.strictEqual(data, null);
        done();
      });
    });

    it('[SE05] touch() must renew the session expiration', (done) => {
      sessions.touch(sessionId, (err) => {
        if (err) return done(err);
        // Verify session is still accessible
        sessions.get(sessionId, (err2, data) => {
          if (err2) return done(err2);
          assert.ok(data, 'session must still be accessible after touch');
          done();
        });
      });
    });

    it('[SE06] getMatching() must return the session id for matching data', (done) => {
      sessions.getMatching({ username: 'testuser' }, (err, id) => {
        if (err) return done(err);
        assert.strictEqual(id, sessionId);
        done();
      });
    });

    it('[SE07] getMatching() must return null for non-matching data', (done) => {
      sessions.getMatching({ username: 'unknown' }, (err, id) => {
        if (err) return done(err);
        assert.strictEqual(id, null);
        done();
      });
    });

    it('[SEGM1] getMatching() with no criteria must return null, not some session', (done) => {
      sessions.generate({ username: 'match-none' }, null, (err, ownId) => {
        if (err) return done(err);
        sessions.getMatching({}, (err2, id) => {
          if (err2) return done(err2);
          assert.strictEqual(id, null);
          sessions.destroy(ownId, done);
        });
      });
    });

    it('[SEGM2] getMatching() with a criterion valued undefined must return null, not a wider match', (done) => {
      sessions.generate({ username: 'match-undef', appId: 'app-a' }, null, (err, ownId) => {
        if (err) return done(err);
        sessions.getMatching({ username: undefined, appId: undefined }, (err2, idAll) => {
          if (err2) return done(err2);
          assert.strictEqual(idAll, null, 'all criteria undefined');
          sessions.getMatching({ username: 'match-undef', appId: undefined }, (err3, idPart) => {
            if (err3) return done(err3);
            assert.strictEqual(idPart, null, 'one criterion undefined');
            sessions.getMatching({ username: 'match-undef', appId: 'app-a' }, (err4, idFull) => {
              if (err4) return done(err4);
              assert.strictEqual(idFull, ownId, 'full criteria still match');
              sessions.destroy(ownId, done);
            });
          });
        });
      });
    });

    it('[SEGM3] getMatching() with a criterion valued null must return null, even for a session storing that null', (done) => {
      sessions.generate({ username: 'match-null', appId: null }, null, (err, ownId) => {
        if (err) return done(err);
        sessions.getMatching({ username: 'match-null', appId: null }, (err2, id) => {
          if (err2) return done(err2);
          assert.strictEqual(id, null, 'null criterion');
          sessions.getMatching({ username: 'match-null' }, (err3, idUser) => {
            if (err3) return done(err3);
            assert.strictEqual(idUser, ownId, 'the session itself is there');
            sessions.destroy(ownId, done);
          });
        });
      });
    });

    it('[SEGM4] getMatching() refuses a boolean, object or array criterion and a key that is not plain with an error; a number criterion matches', async () => {
      const getMatching = (data) => new Promise((resolve, reject) => sessions.getMatching(data, (err, id) => err ? reject(err) : resolve(id)));
      const ownId = await new Promise((resolve, reject) => sessions.generate({ username: 'match-scalar', flag: true, n: 5 }, null, (err, id) => err ? reject(err) : resolve(id)));
      try {
        for (const value of [true, false, { a: 1 }, ['x']]) {
          await assert.rejects(getMatching({ username: 'match-scalar', flag: value }), /must be a string or a finite number/, JSON.stringify(value));
        }
        await assert.rejects(getMatching({ username: 'match-scalar', 'a.b': 'x' }), /not a plain key/);
        await assert.rejects(getMatching({ "x') OR 1=1 --": 'x' }), /not a plain key/);
        assert.strictEqual(await getMatching({ username: 'match-scalar', n: 5 }), ownId);
        assert.strictEqual(await getMatching({ username: 'match-scalar', n: 6 }), null);
      } finally {
        await new Promise((resolve) => sessions.destroy(ownId, resolve));
      }
    });

    it('[SE08] destroy() must remove the session', (done) => {
      sessions.destroy(sessionId, (err) => {
        if (err) return done(err);
        sessions.get(sessionId, (err2, data) => {
          if (err2) return done(err2);
          assert.strictEqual(data, null);
          done();
        });
      });
    });

    it('[SE09] clearAll() must remove all sessions', (done) => {
      sessions.generate({ username: 'user1' }, null, (err) => {
        if (err) return done(err);
        sessions.generate({ username: 'user2' }, null, (err2) => {
          if (err2) return done(err2);
          sessions.clearAll((err3) => {
            if (err3) return done(err3);
            done();
          });
        });
      });
    });

    describe('migration methods', () => {
      it('[SE10] exportAll() must return all raw documents', (done) => {
        sessions.generate({ username: 'export-test' }, null, (err) => {
          if (err) return done(err);
          sessions.exportAll((err2, docs) => {
            if (err2) return done(err2);
            assert.ok(Array.isArray(docs));
            assert.ok(docs.length >= 1);
            sessions.clearAll(done);
          });
        });
      });

      it('[SE11] importAll() must insert raw documents', (done) => {
        const items = [
          { _id: 'import-sess-1', data: { username: 'imported' }, expires: new Date(Date.now() + 86400000) }
        ];
        sessions.importAll(items, (err) => {
          if (err) return done(err);
          sessions.get('import-sess-1', (err2, data) => {
            if (err2) return done(err2);
            assert.ok(data);
            assert.strictEqual(data.username, 'imported');
            sessions.clearAll(done);
          });
        });
      });

      it('[SEIM1] importAll() accepts `expires` in milliseconds and `data` as JSON text', (done) => {
        const expires = Date.now() + 86400000;
        const items = [{ _id: 'import-sess-ms', data: JSON.stringify({ username: 'imported-ms' }), expires }];
        sessions.importAll(items, (err) => {
          if (err) return done(err);
          sessions.get('import-sess-ms', (err2, data) => {
            if (err2) return done(err2);
            assert.deepStrictEqual(data, { username: 'imported-ms' });
            sessions.exportAll((err3, docs) => {
              if (err3) return done(err3);
              const doc = docs.find((d) => d._id === 'import-sess-ms');
              assert.ok(doc);
              assert.strictEqual(new Date(doc.expires).getTime(), expires);
              sessions.destroy('import-sess-ms', done);
            });
          });
        });
      });

      it('[SEIM2] importAll() accepts `expires` as an ISO string and as a digit string', (done) => {
        const isoExpires = Date.now() + 86400000;
        const msExpires = Date.now() + 2 * 86400000;
        const items = [
          { _id: 'import-sess-iso', data: { username: 'imported-iso' }, expires: new Date(isoExpires).toISOString() },
          { _id: 'import-sess-digits', data: { username: 'imported-digits' }, expires: String(msExpires) }
        ];
        sessions.importAll(items, (err) => {
          if (err) return done(err);
          sessions.exportAll((err2, docs) => {
            if (err2) return done(err2);
            const iso = docs.find((d) => d._id === 'import-sess-iso');
            const digits = docs.find((d) => d._id === 'import-sess-digits');
            assert.ok(iso && digits);
            assert.strictEqual(new Date(iso.expires).getTime(), isoExpires);
            assert.strictEqual(new Date(digits.expires).getTime(), msExpires);
            sessions.importAll([{ _id: 'import-sess-bad', data: {}, expires: 'not a date' }], (err3) => {
              assert.ok(err3, 'an unreadable expires is refused');
              sessions.destroy('import-sess-iso', () => sessions.destroy('import-sess-digits', done));
            });
          });
        });
      });

      it('[SE12] importAll() with empty array must be a no-op', (done) => {
        sessions.importAll([], (err) => {
          if (err) return done(err);
          done();
        });
      });
    });
  });
}
