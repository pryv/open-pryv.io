/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for NodeCertLedger: one child key per parent certificate,
 * denied cores, pruning, the cross-process lock.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const NodeCertLedger = require('../../src/bootstrap/NodeCertLedger.ts').default;

const DAY = 86_400_000;
const NOW = Date.parse('2027-01-10T00:00:00Z');

/** A stand-in for ClusterCA.signCsr: a certificate record for `keyHash`, valid `days`. */
function signer (keyHash, { days = 30, now = NOW } = {}) {
  let calls = 0;
  const sign = () => {
    calls++;
    return { certPem: 'PEM', serial: 'S' + Math.random().toString(16).slice(2), fingerprint: 'FP-' + keyHash + '-' + calls, notAfter: now + days * DAY, keyHash };
  };
  sign.calls = () => calls;
  return sign;
}

describe('[NCLG] NodeCertLedger', () => {
  let tmpDir;
  let ledgerPath;
  let ledger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-nodecertledger-'));
    ledgerPath = path.join(tmpDir, 'node-certs.json');
    ledger = new NodeCertLedger({ path: ledgerPath });
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('[NCLG1] lives beside the join-token store', () => {
    assert.equal(NodeCertLedger.pathFor('/var/lib/pryv/bootstrap-tokens.json'), '/var/lib/pryv/node-certs.json');
  });

  it('[NCLG2] a join is recorded as a root (no parent), file 0600', () => {
    const r = ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash: 'k1', now: NOW }, signer('k1'));
    assert.equal(r.ok, true);
    const core = ledger.get('core-b');
    assert.equal(core.certs.length, 1);
    assert.deepEqual({ ...core.certs[0], serial: undefined }, {
      fingerprint: 'FP-k1-1', serial: undefined, notAfter: NOW + 30 * DAY, parent: null, parentNotAfter: null, keyHash: 'k1', issuedAt: NOW, root: 'FP-k1-1'
    });
    assert.equal(core.denied, null);
    assert.equal(core.root, 'FP-k1-1', 'the live root of core-b');
    assert.equal(fs.statSync(ledgerPath).mode & 0o777, 0o600);
    assert.equal(ledger.get('core-x'), null);
  });

  // Mutation caught: no fork rule.
  it('[NCLG3] one child key per parent: the same key gets the certificate already issued, another key is a fork and is not signed', () => {
    const parent = { parent: 'FP-P', parentNotAfter: NOW + 300 * DAY };
    const first = ledger.issue({ coreId: 'core-b', kind: 'renewal', ...parent, keyHash: 'k1', now: NOW }, signer('k1'));
    assert.equal(first.ok, true);
    const againSigner = signer('k1');
    const again = ledger.issue({ coreId: 'core-b', kind: 'renewal', ...parent, keyHash: 'k1', now: NOW + DAY }, againSigner);
    assert.deepEqual(again, { ok: true, cert: first.cert, repeated: true }, 'same key again');
    assert.equal(againSigner.calls(), 0, 'nothing signed again');
    const other = signer('k2');
    assert.deepEqual(ledger.issue({ coreId: 'core-b', kind: 'renewal', ...parent, keyHash: 'k2', now: NOW }, other), { ok: false, reason: 'node-cert-fork' });
    assert.equal(other.calls(), 0, 'nothing signed for the fork');
    assert.equal(ledger.get('core-b').certs.length, 1);
    // the child's own renewal is another parent: a new key is fine there
    const child = ledger.get('core-b').certs[0];
    assert.equal(ledger.issue({ coreId: 'core-b', kind: 'renewal', parent: child.fingerprint, parentNotAfter: child.notAfter, keyHash: 'k3', now: NOW }, signer('k3')).ok, true);
  });

  it('[NCLG4] a parent unknown to the ledger (signed before it existed) gets its first child', () => {
    const r = ledger.issue({ coreId: 'core-b', kind: 'renewal', parent: 'FP-LEGACY', parentNotAfter: NOW + 200 * DAY, keyHash: 'k1', now: NOW }, signer('k1'));
    assert.equal(r.ok, true);
    assert.equal(ledger.get('core-b').certs[0].parent, 'FP-LEGACY');
  });

  // Mutation caught: no deny check.
  it('[NCLG5] a denied core gets no renewal, reissue nor join replay (which never lifts the deny); a first join lifts the deny', () => {
    ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash: 'k1', now: NOW }, signer('k1'));
    ledger.deny('core-b', { now: NOW });
    assert.deepEqual(ledger.get('core-b').denied, { at: NOW });
    const s = signer('k2');
    assert.deepEqual(ledger.issue({ coreId: 'core-b', kind: 'renewal', parent: 'FP-k1-1', parentNotAfter: NOW + DAY, keyHash: 'k2', now: NOW }, s), { ok: false, reason: 'denied' });
    assert.deepEqual(ledger.issue({ coreId: 'core-b', kind: 'reissue', parent: null, keyHash: 'k2', now: NOW }, s), { ok: false, reason: 'denied' });
    // The join request of before the deny, sent again (same key).
    assert.deepEqual(ledger.issue({ coreId: 'core-b', kind: 'join-replay', parent: null, keyHash: 'k1', now: NOW }, s), { ok: false, reason: 'denied' });
    assert.equal(s.calls(), 0);
    assert.deepEqual(ledger.get('core-b').denied, { at: NOW }, 'still denied');
    // Not denied: a replay is signed, and recorded like the join.
    const fresh = signer('k5');
    ledger.issue({ coreId: 'core-r', kind: 'join', parent: null, keyHash: 'k5', now: NOW }, fresh);
    assert.equal(ledger.issue({ coreId: 'core-r', kind: 'join-replay', parent: null, keyHash: 'k5', now: NOW }, fresh).ok, true);
    assert.equal(ledger.get('core-r').certs.length, 2);
    // A first join lifts the deny with a token minted after it only.
    assert.equal(ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash: 'k4', tokenIssuedAt: NOW + 1, now: NOW + 2 }, signer('k4')).ok, true);
    assert.equal(ledger.get('core-b').denied, null);
    // a deny of a core with no certificate is kept
    ledger.deny('core-z', { now: NOW });
    assert.deepEqual(ledger.get('core-z'), { certs: [], denied: { at: NOW } });
  });

  // Mutation caught: the join compared with the first deny instead of the latest.
  it('[NCLGB] a second removal while still denied: a token minted between the two removals no longer lifts the deny', () => {
    ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash: 'k1', now: NOW }, signer('k1'));
    assert.deepEqual(ledger.deny('core-b', { now: NOW + 1000 }), { at: NOW + 1000, already: false });
    // new-core issues a token at NOW + 2000, then the core is removed again before its join.
    assert.deepEqual(ledger.deny('core-b', { now: NOW + 3000 }), { at: NOW + 1000, already: true });
    assert.deepEqual(ledger.get('core-b').denied, { at: NOW + 1000, last: NOW + 3000 });
    const s = signer('k2');
    assert.deepEqual(ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash: 'k2', tokenIssuedAt: NOW + 2000, now: NOW + 4000 }, s), { ok: false, reason: 'denied' });
    assert.equal(s.calls(), 0);
    // A token minted after the latest removal lifts it, reporting the first one.
    const lifted = ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash: 'k3', tokenIssuedAt: NOW + 3001, now: NOW + 5000 }, signer('k3'));
    assert.equal(lifted.ok, true);
    assert.deepEqual(lifted.liftedDeny, { at: NOW + 1000 });
    assert.equal(ledger.get('core-b').denied, null);
  });

  it('[NCLG6] a signing failure records nothing; a certificate for another key is refused', () => {
    assert.throws(() => ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash: 'k1', now: NOW }, () => { throw new Error('openssl down'); }), /openssl down/);
    assert.equal(ledger.get('core-b'), null);
    assert.throws(() => ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash: 'k1', now: NOW }, signer('k9')), /not for the requested key/);
    assert.equal(ledger.get('core-b'), null);
    assert.equal(fs.existsSync(ledgerPath + '.lock'), false, 'lock released');
  });

  it('[NCLG7] refuses incomplete calls', () => {
    assert.throws(() => ledger.issue({ coreId: 'core-b', kind: 'renewal', parent: null, keyHash: 'k1' }, signer('k1')), /names its parent/);
    assert.throws(() => ledger.issue({ coreId: 'core-b', kind: 'renewal', parent: 'FP', keyHash: 'k1' }, signer('k1')), /parentNotAfter is required/);
    assert.throws(() => ledger.issue({ coreId: '', kind: 'join', parent: null, keyHash: 'k1' }, signer('k1')), /coreId/);
    assert.throws(() => ledger.issue({ coreId: 'core-b', kind: 'join', parent: null, keyHash: '' }, signer('k1')), /keyHash/);
  });

  // Mutation caught: pruning on the entry's own expiry only (the fork rule then forgets a child
  // whose parent can still be presented).
  it('[NCLG8] an expired entry is kept while its parent is valid, pruned once both expired', () => {
    const parent = { parent: 'FP-P', parentNotAfter: NOW + 365 * DAY };
    ledger.issue({ coreId: 'core-b', kind: 'renewal', ...parent, keyHash: 'k1', now: NOW }, signer('k1', { days: 30 }));
    ledger.issue({ coreId: 'core-c', kind: 'join', parent: null, keyHash: 'kc', now: NOW }, signer('kc', { days: 30 }));
    const later = NOW + 60 * DAY; // the children have expired, the parent of core-b's has not
    ledger.deny('core-x', { now: later }); // a write: prunes
    assert.deepEqual(ledger.get('core-c'), { certs: [], denied: null, root: 'FP-kc-1' }, 'an expired root entry is pruned, the core keeps its root');
    assert.equal(ledger.get('core-b').certs.length, 1, 'kept: its parent can still be presented');
    assert.deepEqual(ledger.issue({ coreId: 'core-b', kind: 'renewal', ...parent, keyHash: 'k2', now: later }, signer('k2', { now: later })), { ok: false, reason: 'node-cert-fork' });
    const muchLater = NOW + 400 * DAY;
    ledger.deny('core-d', { now: muchLater });
    assert.deepEqual(ledger.get('core-b').certs, [], 'pruned once the parent expired too');
    assert.equal(ledger.get('core-b').root, 'FP-P', 'the root is kept: no second unknown certificate becomes one');
  });

  it('[NCLG9] refuses a file of another version or shape', () => {
    fs.writeFileSync(ledgerPath, JSON.stringify({ version: 2, cores: {} }));
    assert.throws(() => ledger.get('core-b'), /unsupported version 2/);
    fs.writeFileSync(ledgerPath, JSON.stringify({ version: 1, cores: 'x' }));
    assert.throws(() => ledger.get('core-b'), /malformed cores/);
    fs.writeFileSync(ledgerPath, '{');
    assert.throws(() => ledger.get('core-b'), /cannot parse/);
  });

  // Mutation caught: issue() without the lock (both processes read the empty ledger).
  it('[NCLGA] renewals of one parent with different keys in several processes at once: one is signed', async () => {
    const { spawn } = require('node:child_process');
    const modulePath = require.resolve('../../src/bootstrap/NodeCertLedger.ts');
    const startAt = Date.now() + 700;
    const script = (keyHash) => `const NodeCertLedger = require(${JSON.stringify(modulePath)}).default;
const l = new NodeCertLedger({ path: ${JSON.stringify(ledgerPath)} });
while (Date.now() < ${startAt}) {}
const r = l.issue({ coreId: 'core-b', kind: 'renewal', parent: 'FP-P', parentNotAfter: Date.now() + 864e5, keyHash: '${keyHash}' }, () => {
  const t = Date.now(); while (Date.now() - t < 30) {}
  return { certPem: 'PEM', serial: '1', fingerprint: 'FP-${keyHash}', notAfter: Date.now() + 864e5, keyHash: '${keyHash}' };
});
process.stdout.write(JSON.stringify(r));`;
    const results = await Promise.all(['k1', 'k2', 'k3', 'k4', 'k5'].map((k) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script(k)], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
    })));
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.reason === 'node-cert-fork').length, 4);
    assert.equal(ledger.get('core-b').certs.length, 1);
  }).timeout(20000);
});
