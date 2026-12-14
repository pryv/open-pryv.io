/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The audit chain helpers against the reference vectors of `chain_v1`
 * (`fixtures/audit-chain-golden-vectors.json`, computed by an independent
 * implementation): every byte of the canonical form, the row preimage, the
 * genesis, restart and checkpoint hashes. A change here changes what every
 * stored chain and every verifier computes.
 */

import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHAIN_FIELDS, canonicalJson, normaliseAuditRecord, canonicalAuditRecord, rowPreimage, rowHash,
  genesisHash, restartHash, checkpointMessage, AuditChainCanonicalError
} from '../interfaces/auditStorage/auditChain.ts';
import { signingKeyFingerprint } from '../interfaces/backup/chain.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'audit-chain-golden-vectors.json'), 'utf8'));

/** The fixture's input encoding: `{ "$js": "undefined" }` and `{ "$js": "-0" }`. */
function decode (v) {
  if (Array.isArray(v)) return v.map(decode);
  if (v !== null && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '$js') return v.$js === '-0' ? -0 : undefined;
    return Object.fromEntries(keys.map((k) => [k, decode(v[k])]));
  }
  return v;
}

function zeroNegZero (a) {
  return a.map((x) => (typeof x === 'number' && Object.is(x, -0)) ? 0 : x);
}

describe('[ACHV] audit chain: chain_v1 reference vectors', () => {
  it('[ACHV1] the fields and their order are those of the vectors', () => {
    assert.deepStrictEqual([...CHAIN_FIELDS], V.constants.fields);
  });

  for (const v of V.rows) {
    it(`[ACHV2] row ${v.id}: normalised form, canonical bytes, preimage and row hash`, () => {
      const event = decode(v.input);
      const normalised = zeroNegZero(normaliseAuditRecord(event));
      // The fixture holds JSON text: lone surrogates of R17 / R18 survive JSON.parse as such.
      assert.deepStrictEqual(normalised, v.normalised);
      const canonical = canonicalAuditRecord(event);
      assert.strictEqual(canonical.toString('hex'), v.canonicalHex);
      assert.strictEqual(canonical.toString('utf8'), v.canonical);
      assert.strictEqual(rowPreimage(v.seq, v.origin, v.prevHash, canonical).toString('hex'), v.preimageHex);
      assert.strictEqual(rowHash(v.seq, v.origin, v.prevHash, canonical), v.rowHash);
      if (v.sameRowHashAs != null) {
        assert.strictEqual(v.rowHash, V.rows.find((x) => x.id === v.sameRowHashAs).rowHash);
      }
    });
  }

  for (const g of V.genesis) {
    it(`[ACHV3] genesis ${g.id}`, () => {
      assert.strictEqual(genesisHash(g.userId, g.preChainCount, g.startedMs), g.hash);
    });
  }

  it('[ACHV4] restart hash, bound to the restart row\'s own seq', () => {
    for (const r of V.restart) assert.strictEqual(restartHash(r.userId, r.seq), r.hash);
  });

  it('[ACHV5] chain C: each row links to the one before, the restart row to the restart hash', () => {
    let prev = V.chain.genesis;
    for (const row of V.chain.rows) {
      const canonical = canonicalAuditRecord(decode(row.input));
      const expectedPrev = row.origin === 'restart' ? restartHash(V.chain.userId, row.seq) : prev;
      assert.strictEqual(row.prevHash, expectedPrev, row.id);
      assert.strictEqual(rowHash(row.seq, row.origin, expectedPrev, canonical), row.rowHash, row.id);
      prev = row.rowHash;
    }
    assert.strictEqual(prev, V.chain.headAfter.rowHash);
  });

  it('[ACHV6] checkpoint message, its Ed25519 signature (base64) and the key id', () => {
    const k = V.checkpoints[0];
    const message = checkpointMessage(k.userId, k.seq, k.rowHash, k.timeMs, k.reason);
    assert.strictEqual(message.toString('hex'), k.messageHex);
    const seed = Buffer.from(V.testKey.seedHex, 'hex');
    const privateKey = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
    assert.strictEqual(signingKeyFingerprint(privateKey), k.keyId);
    assert.strictEqual(signingKeyFingerprint(crypto.createPublicKey(V.testKey.publicKeyPem)), k.keyId);
    assert.strictEqual(crypto.sign(null, message, privateKey).toString('base64'), k.signatureBase64);
    assert.ok(crypto.verify(null, message, crypto.createPublicKey(V.testKey.publicKeyPem), Buffer.from(k.signatureBase64, 'base64')));
  });

  it('[ACHV7] the canonicalizer: RFC 8785 numbers, key order, lone surrogates replaced, never refused', () => {
    assert.strictEqual(canonicalJson([1e21, 5e-324, -0, 0.1 + 0.2, 1e-7]), '[1e+21,5e-324,0,0.30000000000000004,1e-7]');
    assert.strictEqual(canonicalJson({ '\ud801': 2, '\ud800': 1 }), '{"�":1,"�":2}');
    assert.strictEqual(canonicalJson('a\udc00b\ud83d'), '"a�b�"');
    assert.strictEqual(canonicalJson('😀'), '"😀"');
    // Well-formed text: the same escaping as JSON.stringify, every BMP code unit.
    let all = '';
    for (let c = 0; c < 0x10000; c++) if (c < 0xd800 || c > 0xdfff) all += String.fromCharCode(c);
    assert.strictEqual(canonicalJson(all), JSON.stringify(all));
    assert.throws(() => canonicalJson(NaN), AuditChainCanonicalError);
    assert.throws(() => canonicalJson(new Date(0)), AuditChainCanonicalError);
  });

  it('[ACHV8] the inputs of a hash are checked: seq, origin, prev_hash form, reason', () => {
    const c = Buffer.from('[]');
    const h = V.genesis[0].hash;
    assert.throws(() => rowHash(-1, 'live', h, c));
    assert.throws(() => rowHash(1.5, 'live', h, c));
    assert.throws(() => rowHash(1, 'other', h, c));
    assert.throws(() => rowHash(1, 'live', h.toUpperCase(), c));
    assert.throws(() => checkpointMessage('u', 1, h, 1, 'other'));
  });
});
