/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const { promisify } = require('node:util');
const cuid = require('cuid');
const storage = require('storage');
const storages = require('storages');
const { indexedUserId, unindexUserIds } = require('test-helpers/src/indexedUserIds.ts');
const { createTokenProtection } = require('business/src/accesses/tokenProtection.ts');

/**
 * The peer endpoints of a consent relationship (the token-bearing URLs the
 * core calls the other account with) are a server-only property of the
 * access, `peerEndpoints`, stored as one sealed value; `clientData.cmc` keeps
 * the URLs without their token. Against the engine the run selects
 * (STORAGE_ENGINE), raw rows included.
 */
describe('[PCCD] access peer endpoints at rest', function () {
  this.timeout(30000);
  let storageLayer, accesses, engine, userId;
  const call = (obj, method, ...args) => promisify(obj[method].bind(obj))(...args);
  const tokensAtRest = () => storages.getTokensAtRest();
  const sqliteAccesses = () => require('storages/engines/sqlite/src/user/AccessesSQLite.ts');
  const integrityActive = () => accesses.integrityAccesses.isActive;

  function sqliteUserDb (uid) {
    const { UserBaseStorageDb } = require('storages/engines/sqlite/src/userBaseStorage/UserBaseStorageDb.ts');
    return UserBaseStorageDb.forUser(uid);
  }

  /** The stored row: its whole text, `clientData`, the sealed peer value, `integrity`, `modified`. */
  async function rawRow (uid, id) {
    if (engine === 'postgresql') {
      const res = await storages.databasePG.query('SELECT * FROM accesses WHERE user_id = $1 AND id = $2', [uid, id]);
      const r = res.rows[0];
      return { text: JSON.stringify(r), clientData: r.client_data, peer: r.peer_endpoints ?? null, integrity: r.integrity, modified: r.modified };
    }
    const udb = await sqliteUserDb(uid);
    const r = udb.db.prepare('SELECT * FROM accesses WHERE id = ?').get(id);
    const d = JSON.parse(r.data);
    return { text: r.data, clientData: d.clientData, peer: d.peerEndpointsEnc ?? null, integrity: d.integrity, modified: d.modified };
  }

  /** Overwrite the stored `clientData`, peer value and `integrity` (as stored), as an image before this one wrote them. */
  async function rawWrite (uid, id, { clientData, peer, integrity }) {
    if (engine === 'postgresql') {
      const sets = [];
      const params = [];
      if (clientData !== undefined) { params.push(JSON.stringify(clientData)); sets.push('client_data = $' + params.length + '::jsonb'); }
      if (peer !== undefined) { params.push(peer); sets.push('peer_endpoints = $' + params.length); }
      if (integrity !== undefined) { params.push(integrity); sets.push('integrity = $' + params.length); }
      params.push(uid, id);
      await storages.databasePG.query('UPDATE accesses SET ' + sets.join(', ') + ' WHERE user_id = $' + (params.length - 1) + ' AND id = $' + params.length, params);
      return;
    }
    const udb = await sqliteUserDb(uid);
    const d = JSON.parse(udb.db.prepare('SELECT data FROM accesses WHERE id = ?').get(id).data);
    if (clientData !== undefined) d.clientData = clientData;
    if (peer !== undefined) { if (peer == null) delete d.peerEndpointsEnc; else d.peerEndpointsEnc = peer; }
    if (integrity !== undefined) { if (integrity == null) delete d.integrity; else d.integrity = integrity; }
    udb.db.prepare('UPDATE accesses SET data = ? WHERE id = ?').run(JSON.stringify(d), id);
    udb.readyTables.delete('accesses');
  }

  function hashOf (item) {
    return require('business/src/integrity/index.ts').default.accesses.hash(item);
  }

  /** The conversion pass the upgrade runs (PostgreSQL: the migration; SQLite: the start-up walk). */
  async function conversionPass () {
    if (engine === 'postgresql') {
      return await require('storages/engines/postgresql/migrations/20261128_120000_access_peer_endpoints.js').up({ db: storages.databasePG });
    }
    sqliteAccesses().removeTokenMarker();
    return await tokensAtRest().protectTokensAtRest();
  }

  const TOKEN_LESS = 'https://peer.example.com/alice/';
  function endpoints () {
    const cpTok = 'pccdcp' + cuid();
    const bcTok = 'pccdbc' + cuid();
    return {
      cpTok,
      bcTok,
      counterparty: 'https://' + cpTok + '@peer.example.com/alice/',
      backChannel: 'https://' + bcTok + '@peer.example.com/alice/'
    };
  }
  function cmcClientData (cp = TOKEN_LESS, bc = TOKEN_LESS) {
    return {
      cmc: {
        role: 'counterparty',
        appCode: 'pccd-app',
        counterparty: { username: 'alice', host: 'peer.example.com', apiEndpoint: cp },
        backChannelApiEndpoint: bc
      }
    };
  }
  function relationship (ep, extra = {}) {
    return Object.assign({
      id: cuid(),
      name: 'pccd-' + cuid(),
      type: 'shared',
      permissions: [{ streamId: '*', level: 'read' }],
      clientData: cmcClientData(),
      peerEndpoints: { counterparty: ep.counterparty, backChannel: ep.backChannel }
    }, extra);
  }
  /** The hash an image before this one stored: on the item with the token-bearing `clientData`, without `peerEndpoints`. */
  function previousFormHash (item, clientData) {
    const old = Object.assign({}, item, { clientData });
    delete old.peerEndpoints;
    delete old.integrity;
    return hashOf(old);
  }
  function holdsNoToken (raw, ep, what) {
    assert.ok(!raw.text.includes(ep.cpTok), what + ': the counterparty token is in the stored row');
    assert.ok(!raw.text.includes(ep.bcTok), what + ': the back-channel token is in the stored row');
  }
  const sealedPrefix = () => 'sealed:' + accesses.tokenProtection.kid + '.';
  /** The binding of the stored value: the account and the access row. */
  const peerContext = (uid, id) => 'access-peer-endpoints-v2:' + uid + ':' + id;
  /** The first sealed form, bound to the account only (builds between the two changes). */
  const firstFormValue = (tp, uid, pe) => tp.sealSecret('access-peer-endpoints:' + uid, JSON.stringify(pe));

  before(async () => {
    await storage.userLocalDirectory.init();
    storageLayer = await storage.getStorageLayer();
    accesses = storageLayer.accesses;
    engine = storageLayer.engine;
    userId = await indexedUserId();
  });
  after(async () => {
    await call(accesses, 'removeAll', userId);
    unindexUserIds();
  });

  it('[PCCD1] a relationship access: the stored row holds neither token (clientData token-less, one sealed value); the item has them; its integrity verifies and does not cover them', async () => {
    const ep = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pccd1-' + cuid() }));
    const raw = await rawRow(userId, a.id);
    holdsNoToken(raw, ep, 'insert');
    assert.ok(raw.peer.startsWith(sealedPrefix()), raw.peer);
    assert.strictEqual(raw.clientData.cmc.counterparty.apiEndpoint, TOKEN_LESS);
    assert.strictEqual(raw.clientData.cmc.backChannelApiEndpoint, TOKEN_LESS);
    const found = await call(accesses, 'findOne', userId, { id: a.id }, null);
    assert.deepStrictEqual(found.peerEndpoints, { counterparty: ep.counterparty, backChannel: ep.backChannel });
    assert.deepStrictEqual(found.clientData, cmcClientData());
    if (integrityActive()) {
      assert.strictEqual(found.integrity, a.integrity);
      assert.strictEqual(found.integrity, hashOf(found));
      const without = Object.assign({}, found);
      delete without.peerEndpoints;
      assert.strictEqual(hashOf(without), found.integrity, 'the hash does not cover the peer endpoints');
    }
    // A query cannot test them.
    await assert.rejects(call(accesses, 'findOne', userId, { peerEndpoints: null }, null), /stored sealed/);
  });

  it('[PCCD2] an update writing them (the back-channel arrival), plain and in $set: stored sealed, the item clear, the integrity verifies; a dotted update is refused', async () => {
    const ep = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { peerEndpoints: null, token: 'pccd2-' + cuid() }));
    assert.strictEqual((await rawRow(userId, a.id)).peer, null);
    const updated = await call(accesses, 'updateOne', userId, { id: a.id },
      { clientData: cmcClientData(), peerEndpoints: { counterparty: ep.counterparty }, modified: Date.now() / 1000 });
    let raw = await rawRow(userId, a.id);
    holdsNoToken(raw, ep, 'plain update');
    assert.ok(raw.peer.startsWith(sealedPrefix()), raw.peer);
    assert.deepStrictEqual(updated.peerEndpoints, { counterparty: ep.counterparty });
    if (integrityActive()) assert.strictEqual(updated.integrity, hashOf(updated));
    const again = await call(accesses, 'updateOne', userId, { id: a.id },
      { $set: { peerEndpoints: { counterparty: ep.counterparty, backChannel: ep.backChannel } }, modified: Date.now() / 1000 });
    raw = await rawRow(userId, a.id);
    holdsNoToken(raw, ep, '$set update');
    const found = await call(accesses, 'findOne', userId, { id: a.id }, null);
    assert.deepStrictEqual(found.peerEndpoints, { counterparty: ep.counterparty, backChannel: ep.backChannel });
    if (integrityActive()) assert.strictEqual(again.integrity, hashOf(found));
    if (engine === 'postgresql') {
      await assert.rejects(call(accesses, 'updateOne', userId, { id: a.id }, { $set: { 'peerEndpoints.counterparty': 'x' } }), /written whole/);
    }
  });

  it('[PCCD3] a history row (snapshotHead) stores them sealed; findHistory returns them; a deletion drops them from the record and its history', async () => {
    const ep = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pccd3-' + cuid() }));
    await call(accesses, 'snapshotHead', userId, a.id);
    const [h] = await accesses.findHistory(userId, a.id);
    const raw = await rawRow(userId, h.id);
    holdsNoToken(raw, ep, 'history row');
    assert.ok(raw.peer.startsWith(sealedPrefix()), raw.peer);
    assert.deepStrictEqual(h.peerEndpoints, { counterparty: ep.counterparty, backChannel: ep.backChannel });
    if (integrityActive()) assert.strictEqual(h.integrity, hashOf(h));
    await call(accesses, 'delete', userId, { id: a.id });
    assert.strictEqual((await rawRow(userId, a.id)).peer, null, 'the deletion record');
    assert.strictEqual((await rawRow(userId, h.id)).peer, null, 'its history row');
    const [deletion] = await call(accesses, 'findDeletionRecords', userId, { id: a.id }, null);
    assert.ok(!('peerEndpoints' in deletion));
    if (integrityActive()) assert.strictEqual(deletion.integrity, hashOf(deletion));
  });

  it('[PCCD4] the conversion moves token-bearing endpoints still in clientData (live, history) to the sealed value, the integrity re-hashed in place (modified untouched); a second run changes nothing; a row without one reads the same', async () => {
    const ep = endpoints();
    const live = await call(accesses, 'insertOne', userId, relationship(ep, { peerEndpoints: null, token: 'pccd4-' + cuid() }));
    await call(accesses, 'snapshotHead', userId, live.id);
    const [hist] = await accesses.findHistory(userId, live.id);
    const plain = await call(accesses, 'insertOne', userId, relationship(ep, { peerEndpoints: null, token: 'pccd4-p-' + cuid() }));
    const plainBefore = await call(accesses, 'findOne', userId, { id: plain.id }, null);
    const oldCd = cmcClientData(ep.counterparty, ep.backChannel);
    // as an image before this one wrote them: token-bearing clientData, hash on it
    for (const item of [live, hist]) {
      const integrity = integrityActive() ? accesses.tokenProtection.sealAccessIntegrity(userId, previousFormHash(item, oldCd)) : undefined;
      await rawWrite(userId, item.id, { clientData: oldCd, peer: null, integrity });
    }
    const modifiedBefore = { [live.id]: (await rawRow(userId, live.id)).modified, [hist.id]: (await rawRow(userId, hist.id)).modified };
    if (engine === 'postgresql') {
      // Before the pass a reader still finds the endpoint (in clientData).
      // (SQLite converts a database at its first use in a process.)
      const before = await call(accesses, 'findOne', userId, { id: live.id }, null);
      assert.strictEqual(before.clientData.cmc.counterparty.apiEndpoint, ep.counterparty);
    }
    const res = await conversionPass();
    if (engine === 'postgresql') assert.ok(res.peerEndpoints >= 2, JSON.stringify(res));
    for (const id of [live.id, hist.id]) {
      const raw = await rawRow(userId, id);
      holdsNoToken(raw, ep, id);
      assert.ok(raw.peer.startsWith(sealedPrefix()), raw.peer);
      assert.strictEqual(raw.modified, modifiedBefore[id], 'modified untouched');
    }
    const after = await call(accesses, 'findOne', userId, { id: live.id }, null);
    assert.deepStrictEqual(after.peerEndpoints, { counterparty: ep.counterparty, backChannel: ep.backChannel });
    assert.deepStrictEqual(after.clientData, cmcClientData());
    const [histAfter] = await accesses.findHistory(userId, live.id);
    assert.deepStrictEqual(histAfter.peerEndpoints, { counterparty: ep.counterparty, backChannel: ep.backChannel });
    if (integrityActive()) {
      assert.strictEqual(after.integrity, hashOf(after));
      assert.strictEqual(histAfter.integrity, hashOf(histAfter));
    }
    // a second run changes nothing
    if (engine === 'postgresql') {
      const again = await tokensAtRest().protectTokensAtRest(undefined, { peerEndpoints: true });
      assert.strictEqual(again.peerEndpoints, 0);
    } else {
      assert.strictEqual(await accesses.protectClearRowsOfUser(await sqliteUserDb(userId)), 0);
    }
    assert.deepStrictEqual(await call(accesses, 'findOne', userId, { id: plain.id }, null), plainBefore);
  });

  it('[PCCD5] an app-written credential URL in clientData (own key, array, delegation key) is stored and returned as given', async () => {
    const own = 'https://apptok' + cuid() + '@app.example.com/x/';
    const clientData = {
      myApp: { endpoint: own, list: [own, 'plain'] },
      delegation: { capabilityUrl: own },
      mail: 'someone@example.com'
    };
    const a = await call(accesses, 'insertOne', userId, { id: cuid(), name: 'pccd5-' + cuid(), type: 'app', permissions: [{ streamId: '*', level: 'read' }], clientData });
    const raw = await rawRow(userId, a.id);
    assert.deepStrictEqual(raw.clientData, clientData);
    assert.strictEqual(raw.peer, null);
    const found = await call(accesses, 'findOne', userId, { id: a.id }, null);
    assert.deepStrictEqual(found.clientData, clientData);
    assert.ok(!('peerEndpoints' in found));
  });

  it('[PCCD7] a sealed value tampered, and one copied from another user: the item comes back without them, nothing throws, its token still authenticates', async () => {
    const ep = endpoints();
    const other = await indexedUserId();
    try {
      const tampered = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pccd7-t-' + cuid() }));
      const copied = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pccd7-c-' + cuid() }));
      const elsewhere = await call(accesses, 'insertOne', other, relationship(ep, { token: 'pccd7-o-' + cuid() }));
      const raw = (await rawRow(userId, tampered.id)).peer;
      await rawWrite(userId, tampered.id, { peer: raw.slice(0, -6) + (raw.slice(-6, -5) === 'A' ? 'B' : 'A') + raw.slice(-5) });
      await rawWrite(userId, copied.id, { peer: (await rawRow(other, elsewhere.id)).peer });
      for (const a of [tampered, copied]) {
        const item = await call(accesses, 'findOne', userId, { id: a.id }, null);
        assert.ok(item != null);
        assert.ok(!('peerEndpoints' in item), a.id + ' returned without them');
        assert.strictEqual((await call(accesses, 'findOne', userId, { token: a.token }, null)).id, a.id, 'the token authenticates');
        if (integrityActive()) assert.strictEqual(item.integrity, hashOf(item), 'its integrity still verifies');
        // An update that does not write them (usage tracking) keeps the stored value as it is.
        const stored = (await rawRow(userId, a.id)).peer;
        await call(accesses, 'updateOne', userId, { id: a.id }, { lastUsed: Date.now() / 1000 });
        assert.strictEqual((await rawRow(userId, a.id)).peer, stored, a.id + ': the stored value is kept');
      }
      // A copy between two relationships of the same account: see [PCSB1].
    } finally {
      await call(accesses, 'removeAll', other);
    }
  });

  it('[PCPB1] PostgreSQL: the start probe reads idx_access_peer_clear, built from the probe\'s own predicate', async function () {
    if (engine !== 'postgresql') this.skip();
    const { CLEAR_PEER_ENDPOINTS_WHERE } = require('storages/engines/postgresql/src/user/AccessesPG.ts');
    const def = await storages.databasePG.query('SELECT indexdef FROM pg_indexes WHERE indexname = \'idx_access_peer_clear\'');
    assert.strictEqual(def.rows.length, 1, 'the index exists after the migrations');
    const plan = await storages.databasePG.withTransaction(async (client) => {
      // A tiny test table may be read whole anyway: the point is that the index serves the probe's predicate.
      await client.query('SET LOCAL enable_seqscan = off');
      const res = await client.query('EXPLAIN SELECT user_id, id, client_data FROM accesses WHERE ' + CLEAR_PEER_ENDPOINTS_WHERE +
        ' ORDER BY user_id, id LIMIT 1000');
      return res.rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    assert.ok(plan.includes('idx_access_peer_clear'), plan);
  });

  it('[PCCD14] [PCPB2] a row still holding its peer endpoints in clientData when no token waits (an interrupted pass, a lost compare-and-set) is moved by the next start pass; status counts only real ones', async () => {
    const ep = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { peerEndpoints: null, token: 'pccd14-' + cuid() }));
    const integrity = integrityActive() ? accesses.tokenProtection.sealAccessIntegrity(userId, previousFormHash(a, cmcClientData(ep.counterparty, ep.backChannel))) : undefined;
    await rawWrite(userId, a.id, { clientData: cmcClientData(ep.counterparty, ep.backChannel), peer: null, integrity });
    // A token-less endpoint with an `@` in its path is no credential.
    const atPath = await call(accesses, 'insertOne', userId, relationship(ep, {
      peerEndpoints: null, token: 'pccd14-at-' + cuid(), clientData: cmcClientData('https://peer.example.com/a@b/', 'https://peer.example.com/a@b/')
    }));
    if (engine === 'postgresql') {
      const status = await tokensAtRest().tokensAtRestStatus();
      assert.ok(status.accessPeerEndpoints.clear >= 1, JSON.stringify(status.accessPeerEndpoints));
      const res = await tokensAtRest().protectTokensAtRest();
      assert.strictEqual(res.accesses, 0, 'no token waited');
      assert.ok(res.peerEndpoints >= 1, JSON.stringify(res));
      assert.strictEqual((await tokensAtRest().tokensAtRestStatus()).accessPeerEndpoints.clear, 0, 'the `@` in a path is not counted');
    } else {
      // SQLite: at the next use of the account's database (the walk marker is current).
      await call(accesses, 'findOne', userId, { id: a.id }, null);
    }
    const raw = await rawRow(userId, a.id);
    holdsNoToken(raw, ep, 'after the pass');
    assert.ok(raw.peer.startsWith(sealedPrefix()), raw.peer);
    const found = await call(accesses, 'findOne', userId, { id: a.id }, null);
    if (integrityActive()) assert.strictEqual(found.integrity, hashOf(found));
    assert.deepStrictEqual((await call(accesses, 'findOne', userId, { id: atPath.id }, null)).clientData, cmcClientData('https://peer.example.com/a@b/', 'https://peer.example.com/a@b/'));
  });

  it('[PCCD16] the move of peer endpoints out of clientData while access integrity is off removes the stored integrity (it covered the clientData the move changes)', async () => {
    const ep = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { peerEndpoints: null, token: 'pccd16-' + cuid() }));
    const oldCd = cmcClientData(ep.counterparty, ep.backChannel);
    await rawWrite(userId, a.id, { clientData: oldCd, peer: null, integrity: accesses.tokenProtection.sealAccessIntegrity(userId, previousFormHash(a, oldCd)) });
    assert.ok((await rawRow(userId, a.id)).integrity, 'premise: the row holds an integrity');
    const off = { isActive: false, set: () => {}, rowFormHash: () => '' };
    try {
      if (engine === 'postgresql') {
        const { AccessesPG } = require('storages/engines/postgresql/src/user/AccessesPG.ts');
        await new AccessesPG(storages.databasePG, off, accesses.tokenProtection).movePeerEndpointsOutRows();
      } else {
        const { AccessesSQLite } = sqliteAccesses();
        await new AccessesSQLite(off, accesses.tokenProtection).protectClearRowsOfUser(await sqliteUserDb(userId));
      }
      const raw = await rawRow(userId, a.id);
      holdsNoToken(raw, ep, 'after the move');
      assert.ok(raw.peer.startsWith(sealedPrefix()), raw.peer);
      assert.ok(raw.integrity == null, 'no stale integrity: ' + raw.integrity);
    } finally {
      await call(accesses, 'removeOne', userId, { id: a.id });
    }
  });

  it('[PCCD15] unprotect meeting peer endpoints that do not open still writes the token and the integrity back, leaves the value sealed and lists the access', async () => {
    const ep = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pccd15-' + cuid() }));
    const raw0 = (await rawRow(userId, a.id)).peer;
    const damaged = raw0.slice(0, -6) + (raw0.slice(-6, -5) === 'A' ? 'B' : 'A') + raw0.slice(-5);
    await rawWrite(userId, a.id, { peer: damaged });
    try {
      const res = await tokensAtRest().unprotectTokensAtRest();
      assert.deepStrictEqual(res.peerEndpointsUnreadable.filter((r) => r.id === a.id), [{ userId, id: a.id }], JSON.stringify(res));
      const raw = await rawRow(userId, a.id);
      assert.ok(raw.text.includes(a.token), 'the token is written back in clear');
      assert.strictEqual(raw.peer, damaged, 'the value is left as stored');
      if (integrityActive()) assert.ok(!String(raw.integrity).startsWith('sealed:'), 'the integrity is written back in clear');
    } finally {
      await tokensAtRest().protectTokensAtRest();
      await call(accesses, 'removeOne', userId, { id: a.id });
    }
  });

  it('[PCCD8] [PCSB9] exportAll then importAll under another key and user: clear above, stored under the new key and bound to the same ids; an item of an earlier version (endpoints in clientData) is moved out at import', async () => {
    const ep = endpoints();
    const src = await indexedUserId();
    const dst = await indexedUserId();
    const otherTp = createTokenProtection('pccd8-other-key-' + cuid());
    const otherStore = engine === 'postgresql'
      ? new (require('storages/engines/postgresql/src/user/AccessesPG.ts').AccessesPG)(storages.databasePG, accesses.integrityAccesses, otherTp)
      : new (require('storages/engines/sqlite/src/user/AccessesSQLite.ts').AccessesSQLite)(accesses.integrityAccesses, otherTp);
    try {
      const a = await call(accesses, 'insertOne', src, relationship(ep, { token: 'pccd8-' + cuid() }));
      await call(accesses, 'snapshotHead', src, a.id);
      const exported = await call(accesses, 'exportAll', src);
      // an access of an earlier version, as its backup holds it
      const legacy = relationship(ep, { token: 'pccd8-l-' + cuid(), clientData: cmcClientData(ep.counterparty, ep.backChannel) });
      delete legacy.peerEndpoints;
      await call(otherStore, 'importAll', dst, exported.concat([legacy]));
      const imported = await call(otherStore, 'exportAll', dst);
      assert.strictEqual(imported.length, exported.length + 1);
      // [PCSB9] the restore keeps the ids, and each value opens bound to its own
      assert.deepStrictEqual(imported.map((i) => i.id).sort(), exported.map((e) => e.id).concat([legacy.id]).sort());
      for (const it of imported) {
        const raw = await rawRow(dst, it.id);
        assert.deepStrictEqual(JSON.parse(otherTp.openSecret(peerContext(dst, it.id), raw.peer)),
          { counterparty: ep.counterparty, backChannel: ep.backChannel }, it.id);
      }
      for (const it of imported) {
        assert.deepStrictEqual(it.peerEndpoints, { counterparty: ep.counterparty, backChannel: ep.backChannel }, it.id);
        assert.deepStrictEqual(it.clientData, cmcClientData(), it.id);
        if (integrityActive()) assert.strictEqual(it.integrity, hashOf(it));
        const raw = await rawRow(dst, it.id);
        holdsNoToken(raw, ep, it.id);
        assert.ok(raw.peer.startsWith('sealed:' + otherTp.kid + '.'), raw.peer);
      }
    } finally {
      await call(accesses, 'removeAll', src);
      await call(otherStore, 'removeAll', dst);
    }
  });

  it('[PCCD9] [PCCD13] unprotect writes them back into clientData (the earlier image reads the token-bearing URLs, its integrity verifies there); the pass moves them out again', async () => {
    const ep = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pccd9-' + cuid() }));
    try {
      const res = await tokensAtRest().unprotectTokensAtRest();
      if (engine === 'postgresql') assert.ok(res.peerEndpoints >= 1, JSON.stringify(res));
      // [PCCD13] the row as the earlier image reads it
      const raw = await rawRow(userId, a.id);
      assert.strictEqual(raw.peer, null);
      assert.deepStrictEqual(raw.clientData, cmcClientData(ep.counterparty, ep.backChannel));
      if (integrityActive()) {
        assert.ok(!String(raw.integrity).startsWith('sealed:'), 'written back in clear');
        assert.strictEqual(raw.integrity, previousFormHash(a, raw.clientData), 'the integrity verifies on the earlier form');
      }
      await conversionPass();
      const back = await rawRow(userId, a.id);
      holdsNoToken(back, ep, 'after the pass');
      assert.ok(back.peer.startsWith(sealedPrefix()), back.peer);
      const found = await call(accesses, 'findOne', userId, { id: a.id }, null);
      assert.deepStrictEqual(found.peerEndpoints, { counterparty: ep.counterparty, backChannel: ep.backChannel });
      if (integrityActive()) assert.strictEqual(found.integrity, hashOf(found));
    } finally {
      await tokensAtRest().protectTokensAtRest();
    }
  });

  it('[PCCD10] rekey re-seals them under the configured key; one that does not open under its previous key is left and reported', async () => {
    const ep = endpoints();
    const previous = createTokenProtection('pccd10-previous-' + cuid());
    const ctx = 'access-peer-endpoints:' + userId;
    const value = JSON.stringify({ counterparty: ep.counterparty });
    const good = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pccd10-g-' + cuid() }));
    const bad = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pccd10-b-' + cuid() }));
    await rawWrite(userId, good.id, { peer: previous.sealSecret(ctx, value) });
    // under the previous key, but bound to another user: does not open here
    await rawWrite(userId, bad.id, { peer: previous.sealSecret('access-peer-endpoints:another-user', value) });
    try {
      const status = await tokensAtRest().tokensAtRestStatus();
      assert.ok(status.accessPeerEndpoints.sealedOtherKeys[previous.kid] >= 2, JSON.stringify(status.accessPeerEndpoints));
      const res = await tokensAtRest().rekeyTokensAtRest([previous]);
      assert.strictEqual(res.remaining, true, JSON.stringify(res));
      assert.ok((await rawRow(userId, good.id)).peer.startsWith(sealedPrefix()), 'the readable one is re-keyed');
      assert.ok((await rawRow(userId, bad.id)).peer.startsWith('sealed:' + previous.kid + '.'), 'the unreadable one is left');
      if (engine === 'postgresql') assert.deepStrictEqual(res.peerEndpointsUnreadable.filter((r) => r.id === bad.id), [{ userId, id: bad.id }]);
      assert.deepStrictEqual((await call(accesses, 'findOne', userId, { id: good.id }, null)).peerEndpoints, { counterparty: ep.counterparty });
    } finally {
      await call(accesses, 'removeOne', userId, { id: bad.id });
    }
  });

  // ---- Bound to the access row ----

  /** The one-time rebind of the first sealed form (PostgreSQL: its migration; SQLite: the start-up walk). */
  async function rebindPass () {
    if (engine === 'postgresql') {
      return await require('storages/engines/postgresql/migrations/20261130_120000_access_peer_endpoints_bound.js').up({ db: storages.databasePG });
    }
    sqliteAccesses().removeTokenMarker();
    return await tokensAtRest().protectTokensAtRest();
  }
  /** SQLite: the walk of this version done, so a first use does not rebind (the state of a started core). */
  function walkDone () {
    if (engine === 'sqlite') sqliteAccesses().writeTokenMarker(accesses.tokenProtection.kid);
  }
  const notOpeningIds = async () => (await tokensAtRest().tokensAtRestStatus()).accessPeerEndpoints.notOpeningAccesses
    .filter((r) => r.userId === userId).map((r) => r.id);

  it('[PCSB1] [PCSB10] a sealed value copied from another relationship of the same account naming the SAME peer endpoint: the target reads without it, the source still opens; status lists it as not opening', async () => {
    const ep1 = endpoints();
    const ep2 = endpoints();
    const target = await call(accesses, 'insertOne', userId, relationship(ep1, { token: 'pcsb1-t-' + cuid() }));
    const source = await call(accesses, 'insertOne', userId, relationship(ep2, { token: 'pcsb1-s-' + cuid() }));
    try {
      // premise: both name the same endpoint, so the clientData check alone cannot tell the copy
      assert.deepStrictEqual(target.clientData, source.clientData);
      await rawWrite(userId, target.id, { peer: (await rawRow(userId, source.id)).peer });
      walkDone();
      const read = await call(accesses, 'findOne', userId, { id: target.id }, null);
      assert.ok(read != null);
      assert.ok(!('peerEndpoints' in read), 'the copied value does not open');
      const { peerEndpointOf } = require('cmc/src/peerEndpoints.ts');
      assert.strictEqual(peerEndpointOf(read, 'counterparty'), undefined);
      assert.strictEqual((await call(accesses, 'findOne', userId, { token: target.token }, null)).id, target.id, 'the token authenticates');
      assert.deepStrictEqual((await call(accesses, 'findOne', userId, { id: source.id }, null)).peerEndpoints,
        { counterparty: ep2.counterparty, backChannel: ep2.backChannel }, 'the source still opens');
      // [PCSB10]
      const status = await tokensAtRest().tokensAtRestStatus();
      assert.ok(status.accessPeerEndpoints.notOpening >= 1, JSON.stringify(status.accessPeerEndpoints));
      const ids = await notOpeningIds();
      assert.ok(ids.includes(target.id), JSON.stringify(ids));
      assert.ok(!ids.includes(source.id));
    } finally {
      await call(accesses, 'removeOne', userId, { id: target.id });
      await call(accesses, 'removeOne', userId, { id: source.id });
    }
  });

  it('[PCSB8] a value of the first sealed form (bound to the account only) is not used by a lookup before the rebind', async () => {
    const ep = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pcsb8-' + cuid() }));
    try {
      await rawWrite(userId, a.id, { peer: firstFormValue(accesses.tokenProtection, userId, { counterparty: ep.counterparty, backChannel: ep.backChannel }) });
      walkDone();
      const read = await call(accesses, 'findOne', userId, { id: a.id }, null);
      assert.ok(!('peerEndpoints' in read), 'strict read: no fallback to the first form');
      assert.ok((await notOpeningIds()).includes(a.id), 'listed by status until the rebind');
    } finally {
      await call(accesses, 'removeOne', userId, { id: a.id });
    }
  });

  it('[PCSB3] the rebind: values of the first form open bound to their row after the pass (live and history), a second run changes nothing; SQLite also at the first use while the walk is pending', async () => {
    const ep = endpoints();
    const pe = { counterparty: ep.counterparty, backChannel: ep.backChannel };
    const live = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pcsb3-' + cuid() }));
    await call(accesses, 'snapshotHead', userId, live.id);
    const [hist] = await accesses.findHistory(userId, live.id);
    try {
      for (const id of [live.id, hist.id]) await rawWrite(userId, id, { peer: firstFormValue(accesses.tokenProtection, userId, pe) });
      const integrityBefore = (await rawRow(userId, live.id)).integrity;
      const res = await rebindPass();
      if (engine === 'postgresql') assert.ok(res.peerEndpoints >= 2, JSON.stringify(res));
      else assert.ok(res.peerEndpointsRebound >= 2, JSON.stringify(res));
      for (const id of [live.id, hist.id]) {
        const raw = await rawRow(userId, id);
        assert.deepStrictEqual(JSON.parse(accesses.tokenProtection.openSecret(peerContext(userId, id), raw.peer)), pe, id + ' bound to its row');
      }
      assert.strictEqual((await rawRow(userId, live.id)).integrity, integrityBefore, 'the integrity is not touched');
      const read = await call(accesses, 'findOne', userId, { id: live.id }, null);
      assert.deepStrictEqual(read.peerEndpoints, pe);
      if (integrityActive()) assert.strictEqual(read.integrity, hashOf(read));
      assert.deepStrictEqual((await accesses.findHistory(userId, live.id))[0].peerEndpoints, pe);
      // a second run changes nothing
      const again = await rebindPass();
      if (engine === 'postgresql') assert.strictEqual(again.peerEndpoints, 0);
      else assert.strictEqual(again.peerEndpointsRebound, 0);
      if (engine === 'sqlite') {
        // the first use of a database the walk did not visit yet
        sqliteAccesses().removeTokenMarker();
        await rawWrite(userId, live.id, { peer: firstFormValue(accesses.tokenProtection, userId, pe) });
        assert.deepStrictEqual((await call(accesses, 'findOne', userId, { id: live.id }, null)).peerEndpoints, pe);
        assert.strictEqual(await accesses.rebindPeerEndpointsOfUser(await sqliteUserDb(userId)), 0);
        walkDone();
      }
    } finally {
      await call(accesses, 'removeAll', userId);
    }
  });

  it('[PCSB3] PostgreSQL: the rebind is a compare-and-set on the stored value (a row changed meanwhile is skipped)', async function () {
    if (engine !== 'postgresql') this.skip();
    const ep = endpoints();
    const pe = { counterparty: ep.counterparty };
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pcsb3c-' + cuid() }));
    try {
      await rawWrite(userId, a.id, { peer: firstFormValue(accesses.tokenProtection, userId, pe) });
      const meanwhile = accesses.tokenProtection.sealSecret(peerContext(userId, a.id), JSON.stringify({ backChannel: ep.backChannel }));
      let raced = false;
      const racingDb = {
        query: async (sql, params) => {
          if (!raced && sql.startsWith('UPDATE accesses SET peer_endpoints') && params[2] === a.id) {
            raced = true;
            await storages.databasePG.query('UPDATE accesses SET peer_endpoints = $1 WHERE user_id = $2 AND id = $3', [meanwhile, userId, a.id]);
          }
          return await storages.databasePG.query(sql, params);
        }
      };
      const { AccessesPG } = require('storages/engines/postgresql/src/user/AccessesPG.ts');
      const store = new AccessesPG(racingDb, { isActive: false, set: () => {} }, accesses.tokenProtection);
      await store.rebindPeerEndpointsRows();
      assert.ok(raced, 'premise: the row was rewritten between read and write');
      assert.strictEqual((await rawRow(userId, a.id)).peer, meanwhile, 'the value written meanwhile is kept');
    } finally {
      await call(accesses, 'removeOne', userId, { id: a.id });
    }
  });

  it('[PCSB4] a value of the first form naming another endpoint than the row: not rebound, listed, reads absent; unprotect leaves it sealed and lists it', async () => {
    const ep = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pcsb4-' + cuid() }));
    const foreign = firstFormValue(accesses.tokenProtection, userId, { counterparty: 'https://pcsb4tok' + cuid() + '@elsewhere.example.com/bob/' });
    await rawWrite(userId, a.id, { peer: foreign });
    try {
      const res = await rebindPass();
      if (engine === 'postgresql') assert.ok(res.unreadable.some((r) => r.id === a.id), JSON.stringify(res));
      assert.strictEqual((await rawRow(userId, a.id)).peer, foreign, 'not rebound');
      walkDone();
      assert.ok(!('peerEndpoints' in await call(accesses, 'findOne', userId, { id: a.id }, null)));
      assert.ok((await notOpeningIds()).includes(a.id));
      const un = await tokensAtRest().unprotectTokensAtRest();
      assert.deepStrictEqual(un.peerEndpointsUnreadable.filter((r) => r.id === a.id), [{ userId, id: a.id }], JSON.stringify(un));
      const raw = await rawRow(userId, a.id);
      assert.strictEqual(raw.peer, foreign, 'left sealed');
      assert.deepStrictEqual(raw.clientData, cmcClientData(), 'nothing written into clientData');
    } finally {
      await tokensAtRest().protectTokensAtRest();
      await call(accesses, 'removeOne', userId, { id: a.id });
    }
  });

  it('[PCSB5] an update of a relationship (snapshot then head update): the head and the history row each open bound to their own id; the head value copied onto the history row does not open', async () => {
    const ep = endpoints();
    const ep2 = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pcsb5-' + cuid() }));
    try {
      await call(accesses, 'snapshotHead', userId, a.id);
      await call(accesses, 'updateOne', userId, { id: a.id },
        { peerEndpoints: { counterparty: ep2.counterparty, backChannel: ep2.backChannel }, modified: Date.now() / 1000 });
      const head = await call(accesses, 'findOne', userId, { id: a.id }, null);
      const [hist] = await accesses.findHistory(userId, a.id);
      assert.deepStrictEqual(head.peerEndpoints, { counterparty: ep2.counterparty, backChannel: ep2.backChannel });
      assert.deepStrictEqual(hist.peerEndpoints, { counterparty: ep.counterparty, backChannel: ep.backChannel });
      for (const id of [a.id, hist.id]) {
        const raw = await rawRow(userId, id);
        assert.ok(JSON.parse(accesses.tokenProtection.openSecret(peerContext(userId, id), raw.peer)) != null, id);
      }
      await rawWrite(userId, hist.id, { peer: (await rawRow(userId, a.id)).peer });
      walkDone();
      const [histAfter] = await accesses.findHistory(userId, a.id);
      assert.ok(!('peerEndpoints' in histAfter) || histAfter.peerEndpoints == null, 'the copied head value does not open on the history row');
    } finally {
      await call(accesses, 'removeAll', userId);
    }
  });

  it('[PCSB6] PostgreSQL: an update writing peer endpoints needs a one-row query by id; updateMany writes none; $unset and null pass', async function () {
    if (engine !== 'postgresql') this.skip();
    const ep = endpoints();
    const a = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pcsb6-' + cuid() }));
    try {
      const pe = { counterparty: ep.counterparty };
      await assert.rejects(call(accesses, 'updateOne', userId, { name: a.name }, { peerEndpoints: pe }), /written by access id/);
      await assert.rejects(call(accesses, 'updateOne', userId, { id: { $in: [a.id] } }, { $set: { peerEndpoints: pe } }), /written by access id/);
      await assert.rejects(call(accesses, 'updateMany', userId, { id: a.id }, { peerEndpoints: pe }), /written by access id/);
      assert.ok((await rawRow(userId, a.id)).peer.startsWith(sealedPrefix()), 'nothing written');
      await call(accesses, 'updateMany', userId, { name: a.name }, { peerEndpoints: null });
      assert.strictEqual((await rawRow(userId, a.id)).peer, null);
      await call(accesses, 'updateOne', userId, { id: a.id }, { peerEndpoints: pe });
      await call(accesses, 'updateMany', userId, { name: a.name }, { $unset: { peerEndpoints: 1 } });
      assert.strictEqual((await rawRow(userId, a.id)).peer, null);
    } finally {
      await call(accesses, 'removeOne', userId, { id: a.id });
    }
  });

  it('[PCSB7] rekey re-seals values of both forms bound to their row under the configured key; unprotect moves both forms back and the integrity verifies on the earlier form', async () => {
    const ep = endpoints();
    const pe = { counterparty: ep.counterparty, backChannel: ep.backChannel };
    const previous = createTokenProtection('pcsb7-previous-' + cuid());
    const bound = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pcsb7-b-' + cuid() }));
    const first = await call(accesses, 'insertOne', userId, relationship(ep, { token: 'pcsb7-f-' + cuid() }));
    try {
      await rawWrite(userId, bound.id, { peer: previous.sealSecret(peerContext(userId, bound.id), JSON.stringify(pe)) });
      await rawWrite(userId, first.id, { peer: firstFormValue(previous, userId, pe) });
      await tokensAtRest().rekeyTokensAtRest([previous]);
      for (const id of [bound.id, first.id]) {
        const raw = await rawRow(userId, id);
        assert.ok(raw.peer.startsWith(sealedPrefix()), id);
        assert.deepStrictEqual(JSON.parse(accesses.tokenProtection.openSecret(peerContext(userId, id), raw.peer)), pe, id);
      }
      // unprotect: one value bound to its row, one of the first form, both under the configured key
      await rawWrite(userId, first.id, { peer: firstFormValue(accesses.tokenProtection, userId, pe) });
      const un = await tokensAtRest().unprotectTokensAtRest();
      assert.deepStrictEqual(un.peerEndpointsUnreadable.filter((r) => r.id === bound.id || r.id === first.id), []);
      for (const item of [bound, first]) {
        const raw = await rawRow(userId, item.id);
        assert.strictEqual(raw.peer, null, item.id);
        assert.deepStrictEqual(raw.clientData, cmcClientData(ep.counterparty, ep.backChannel), item.id);
        if (integrityActive()) assert.strictEqual(raw.integrity, previousFormHash(item, raw.clientData), item.id + ': the integrity verifies on the earlier form');
      }
    } finally {
      await tokensAtRest().protectTokensAtRest();
      await call(accesses, 'removeOne', userId, { id: bound.id });
      await call(accesses, 'removeOne', userId, { id: first.id });
    }
  });
});
