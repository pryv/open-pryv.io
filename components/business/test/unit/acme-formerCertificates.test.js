/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [ACFC] which former certificate `bin/certificates.js retire` may revoke:
 * the folder read (`readFormerCertificates`), what this core serves
 * (`servedFiles`) and the verdict (`revocationVerdict`), on certificates
 * signed by the mock CA (no ACME exchange).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startMockCa, hasOpenssl } = require('../support/mockAcmeCa.js');
const { readFormerCertificates, servedFiles, servedFileOf, revocationVerdict } = require('../../src/acme/formerCertificates.ts');

describe('[ACFC] former certificates: the folder, what is served, the verdict', function () {
  this.timeout(30_000);
  let ca, work;

  before(async function () {
    if (!hasOpenssl()) {
      console.log('  skipping: openssl not available');
      return this.skip();
    }
    ca = await startMockCa();
  });
  after(async () => { await ca?.close(); });
  beforeEach(() => { work = fs.mkdtempSync(path.join(os.tmpdir(), 'acfc-')); });
  afterEach(() => { fs.rmSync(work, { recursive: true, force: true }); });

  function writePair (dir, issued, key = issued.keyPem) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fullchain.pem'), issued.certPem + issued.chainPem);
    fs.writeFileSync(path.join(dir, 'privkey.pem'), key);
  }
  /** A tlsDir serving `issued` for `hostname`, and the options of the verdict on it. */
  function serving (hostname, issued, certFile = null) {
    const tlsDir = path.join(work, 'tls');
    const file = servedFileOf(tlsDir, hostname);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, issued.certPem + issued.chainPem);
    const read = servedFiles(tlsDir, certFile);
    assert.deepEqual(read.problems, []);
    return { served: read.files, servedFileOf: (h) => servedFileOf(tlsDir, h) };
  }
  const readOne = (issued) => {
    writePair(path.join(work, 'former', 'x'), issued);
    const read = readFormerCertificates(path.join(work, 'former'));
    assert.deepEqual(read.problems, []);
    return read.certificates[0];
  };

  it('[ACFC1] a former certificate of a live hostname, served elsewhere: revoke; the live one: refused', () => {
    const live = ca.issueDirect({ names: ['a.test'] });
    const former = readOne(ca.issueDirect({ names: ['a.test'] }));
    const opts = serving('a.test', live);
    assert.deepEqual(revocationVerdict(former, [{ hostname: 'a.test', certPem: live.certPem }], opts), { action: 'revoke' });
    const asLive = readOne(live);
    assert.match(revocationVerdict(asLive, [{ hostname: 'a.test', certPem: live.certPem }], opts).reason, /stored as live for a\.test/);
  });

  it('[ACFC2] the same serial from the same issuer with another DER counts as the live certificate', () => {
    const live = ca.issueDirect({ names: ['b.test'], serial: 777001 });
    const twin = ca.issueDirect({ names: ['b.test'], serial: 777001 });
    assert.notEqual(live.certPem, twin.certPem, 'another DER');
    const former = readOne(twin);
    const verdict = revocationVerdict(former, [{ hostname: 'b.test', certPem: live.certPem }], serving('b.test', live));
    assert.equal(verdict.action, 'refuse');
    assert.match(verdict.reason, /stored as live for b\.test/);
  });

  it('[ACFC3] a wildcard row: the certificate of *.d.test + d.test is covered by it, served from wildcard.d.test', () => {
    const live = ca.issueDirect({ names: ['*.d.test', 'd.test'] });
    const former = readOne(ca.issueDirect({ names: ['*.d.test', 'd.test'] }));
    assert.deepEqual(former.names, ['*.d.test', 'd.test']);
    const opts = serving('*.d.test', live);
    assert.ok(opts.served.some((s) => s.path.endsWith(path.join('wildcard.d.test', 'fullchain.pem'))));
    assert.deepEqual(revocationVerdict(former, [{ hostname: '*.d.test', certPem: live.certPem }], opts), { action: 'revoke' });
  });

  it('[ACFC4] refused: a stored certificate of its hostname that cannot be read; no served file for a covering hostname; served from http.ssl.certFile', () => {
    const live = ca.issueDirect({ names: ['e.test'] });
    const former = readOne(ca.issueDirect({ names: ['e.test'] }));
    const opts = serving('e.test', live);
    assert.match(revocationVerdict(former, [{ hostname: 'e.test', certPem: 'not a certificate' }], opts).reason, /stored certificate of e\.test .*cannot be read/);
    const nothingServed = { served: [], servedFileOf: (h) => servedFileOf(path.join(work, 'empty'), h) };
    assert.match(revocationVerdict(former, [{ hostname: 'e.test', certPem: live.certPem }], nothingServed).reason, /cannot tell what this core serves for e\.test: .*fullchain\.pem not found/);
    const certFile = path.join(work, 'ssl', 'cert.pem');
    fs.mkdirSync(path.dirname(certFile), { recursive: true });
    fs.writeFileSync(certFile, former.certPem);
    const withCertFile = serving('e.test', live, certFile);
    assert.match(revocationVerdict(former, [{ hostname: 'e.test', certPem: live.certPem }], withCertFile).reason, new RegExp('this core still serves it \\(' + certFile.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '\\)'));
  });

  it('[ACFC5] expired: left out, before any other judgement (a retired name does not block the run); a retired name otherwise: refused with the way on', () => {
    const former = readOne(ca.issueDirect({ names: ['f.test'] }));
    const later = former.notAfter + 1000;
    assert.deepEqual(revocationVerdict(former, [], { served: [], servedFileOf: () => '/none', nowMs: later }), { action: 'expired' });
    const verdict = revocationVerdict(former, [], { served: [], servedFileOf: () => '/none' });
    assert.equal(verdict.action, 'refuse');
    assert.match(verdict.reason, /no certificate of the platform store is for f\.test.*move its folder out of .*former to revoke the others/);
  });

  it('[ACFC6] the folder: a certificate directly in it; else its subfolders, with what is left out said (a file, a symbolic link, a folder without fullchain.pem)', () => {
    const issued = ca.issueDirect({ names: ['g.test'] });
    const flat = path.join(work, 'flat');
    writePair(flat, issued);
    const direct = readFormerCertificates(flat);
    assert.equal(direct.certificates.length, 1);
    assert.equal(direct.certificates[0].dir, flat);
    assert.deepEqual(direct.leftOut, []);

    const nested = path.join(work, 'nested');
    writePair(path.join(nested, 'g.test'), issued);
    fs.mkdirSync(path.join(nested, 'keyonly'));
    fs.writeFileSync(path.join(nested, 'keyonly', 'privkey.pem'), issued.keyPem);
    fs.writeFileSync(path.join(nested, 'notes.txt'), 'x');
    fs.symlinkSync(path.join(nested, 'g.test'), path.join(nested, 'linked'));
    const read = readFormerCertificates(nested);
    assert.deepEqual(read.certificates.map((c) => path.basename(c.dir)), ['g.test']);
    assert.deepEqual(read.leftOut, ['keyonly (no fullchain.pem)', 'linked (not a folder)', 'notes.txt (not a folder)']);

    const wrongKey = path.join(work, 'wrong');
    writePair(wrongKey, issued, ca.issueDirect({ names: ['g.test'] }).keyPem);
    assert.match(readFormerCertificates(wrongKey).problems[0], /privkey\.pem is not the key of the certificate/);
    assert.match(readFormerCertificates(path.join(work, 'none')).problems[0], /not a folder/);
  });

  it('[ACFC7] what is served: a symbolic link to a folder of tlsDir is followed; a certFile that does not exist is not served, one that cannot be read is a problem', () => {
    const issued = ca.issueDirect({ names: ['h.test'] });
    const real = path.join(work, 'elsewhere', 'h.test');
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, 'fullchain.pem'), issued.certPem);
    const tlsDir = path.join(work, 'tls');
    fs.mkdirSync(tlsDir);
    fs.symlinkSync(real, path.join(tlsDir, 'h.test'));
    const linked = servedFiles(tlsDir, path.join(work, 'no-such-cert.pem'));
    assert.deepEqual(linked.problems, [], 'a missing certFile serves nothing, no problem');
    assert.deepEqual(linked.files.map((f) => f.path), [path.join(tlsDir, 'h.test', 'fullchain.pem')]);
    const former = readOne(issued);
    assert.match(revocationVerdict(former, [{ hostname: 'h.test', certPem: ca.issueDirect({ names: ['h.test'] }).certPem }], { served: linked.files, servedFileOf: (h) => servedFileOf(tlsDir, h) }).reason,
      /this core still serves it/, 'served through the link');
    const folderAsFile = path.join(work, 'ssl-folder');
    fs.mkdirSync(folderAsFile);
    const unreadable = servedFiles(tlsDir, folderAsFile);
    assert.equal(unreadable.problems.length, 1);
    assert.match(unreadable.problems[0], /cannot read http\.ssl\.certFile .*ssl-folder \(EISDIR\): what this core serves cannot be told/);
  });

  it('[ACFC8] no served file for a covering hostname: the refusal says how to go on when the folders hold several hostnames', () => {
    const live = ca.issueDirect({ names: ['i.test'] });
    const former = readOne(ca.issueDirect({ names: ['i.test'] }));
    const verdict = revocationVerdict(former, [{ hostname: 'i.test', certPem: live.certPem }], { served: [], servedFileOf: (h) => servedFileOf(path.join(work, 'tls'), h) });
    assert.match(verdict.reason, /several hostnames served by different cores, move this one's folder out of .*former and revoke it from the core that serves it/);
  });
});
