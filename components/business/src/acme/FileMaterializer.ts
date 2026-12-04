/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';

import type { ValidityVerdict } from './certUtils.ts';
const require = createRequire(import.meta.url);
/**
 * Watch PlatformDB for a certificate's rotation, materialize it on local
 * disk, and notify in-process http servers + (optionally) an
 * operator-supplied external reload script.
 *
 * Every core runs this loop (renewer or not). When the renewer core
 * (`letsEncrypt.certRenewer: true`) renews a cert, rqlite replicates the
 * new row into every core's local rqlite snapshot; each core's
 * materializer picks up the change on its next tick and:
 *   1. Decrypts the keyPem via CertRenewer.getCertificate.
 *   2. Refuses a cert outside the local clock's validity window.
 *   3. Writes {tlsDir}/{hostnameDir}/fullchain.pem + privkey.pem (0600
 *      on the key file).
 *   4. Calls onRotate(certPath, keyPath, hostname): AcmeOrchestrator.build
 *      wires the master's hook (mirror to `http.ssl.*`, workers hot-swap
 *      their TLS context) and letsEncrypt.onRotateScript if configured.
 *
 * No scheduling here: the caller drives the `checkOnce()` tick
 * via setInterval or whatever scheduler fits. Detection is by SHA-256
 * fingerprint: the on-disk cert is hashed and compared to the incoming
 * one; the only state kept in memory is the last refused fingerprint, so
 * a refusal is logged once.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { hostnameToDirName, checkValidityWindow } = require('./certUtils.ts');

type CertRecord = { certPem: string; chainPem?: string; keyPem: string; expiresAt: number };
type CertRenewer = { getCertificate (hostname: string): Promise<CertRecord | null> };
type OnRotateFn = (certPath: string, keyPath: string, hostname: string) => Promise<unknown>;
type LogLine = (msg: string) => void;
type ValidateCertFn = (pem: string) => ValidityVerdict;
type WriteOpts = { mode?: number; [k: string]: unknown };

class FileMaterializer {
  #certRenewer: CertRenewer;
  #tlsDir: string;
  #hostname: string;
  #onRotate: OnRotateFn;
  #log: LogLine;
  #validateCert: ValidateCertFn;
  #lastRefusedFingerprint: string | null = null;

  /**
   * @param opts.certRenewer  - exposes getCertificate(hostname) returning decrypted record
   * @param opts.tlsDir       - root dir; certs go in <tlsDir>/<normalised-host>/
   * @param opts.hostname     - which hostname this core cares about (e.g. '*.mc.example.com')
   * @param [opts.onRotate] - (certPath, keyPath, hostname) => Promise; called after a successful write; its errors are logged
   * @param [opts.log]      - default: console.log with an `[fm] ` prefix
   * @param [opts.validateCert] - (pem) => verdict; a cert outside the local clock's validity
   *                              window is not written. Default: checkValidityWindow, 30 s skew.
   */
  constructor ({ certRenewer, tlsDir, hostname, onRotate, log, validateCert }: { certRenewer?: CertRenewer; tlsDir?: string; hostname?: string; onRotate?: OnRotateFn; log?: LogLine; validateCert?: ValidateCertFn } = {}) {
    if (certRenewer == null) throw new Error('FileMaterializer: certRenewer is required');
    if (!tlsDir) throw new Error('FileMaterializer: tlsDir is required');
    if (!hostname) throw new Error('FileMaterializer: hostname is required');
    this.#certRenewer = certRenewer;
    this.#tlsDir = tlsDir;
    this.#hostname = hostname;
    this.#onRotate = onRotate || (async () => {});
    this.#log = log || ((msg: string) => console.log('[fm] ' + msg));
    this.#validateCert = validateCert || ((pem: string) => checkValidityWindow(pem));
  }

  get hostDir () {
    return path.join(this.#tlsDir, hostnameToDirName(this.#hostname));
  }

  get certPath () { return path.join(this.hostDir, 'fullchain.pem'); }
  get keyPath () { return path.join(this.hostDir, 'privkey.pem'); }

  /**
   * Pull the current cert from PlatformDB. If it differs from what's on
   * disk (or there's nothing on disk) and passes validateCert, write it and
   * invoke onRotate. Returns `{ rotated: boolean, reason: string }` so the
   * caller can log / telemeter; reason is `no-cert-in-platformdb`,
   * `unchanged`, `validity-<verdict reason>`, `initial-write` or `cert-changed`.
   */
  async checkOnce () {
    const cert = await this.#certRenewer.getCertificate(this.#hostname);
    if (cert == null) {
      return { rotated: false, reason: 'no-cert-in-platformdb' };
    }

    const incoming = (cert.certPem || '') + (cert.chainPem || '');
    const onDisk = this.#readIfExists(this.certPath);
    if (onDisk != null && sha256(onDisk) === sha256(incoming)) {
      return { rotated: false, reason: 'unchanged' };
    }

    // A cert outside the local clock's validity window would fail every
    // handshake: write nothing, so neither the on-disk copy, the http.ssl.*
    // mirror nor the workers change. The next tick retries (self-heals once
    // the clock is fixed); the refusal is logged once per cert.
    const verdict = this.#validateCert(incoming);
    if (!verdict.ok) {
      const fingerprint = sha256(incoming);
      if (fingerprint !== this.#lastRefusedFingerprint) {
        this.#lastRefusedFingerprint = fingerprint;
        this.#log(`refusing to materialize ${this.#hostname}: ${verdict.detail}`);
      }
      return { rotated: false, reason: 'validity-' + verdict.reason };
    }
    this.#lastRefusedFingerprint = null;

    fs.mkdirSync(this.hostDir, { recursive: true });
    writeAtomic(this.certPath, incoming, { mode: 0o644 });
    writeAtomic(this.keyPath, cert.keyPem, { mode: 0o600 });
    this.#log(`rotated ${this.#hostname} (expires ${new Date(cert.expiresAt).toISOString()})`);

    try {
      await this.#onRotate(this.certPath, this.keyPath, this.#hostname);
    } catch (err: unknown) {
      // onRotate failure is the operator's concern: surface it but don't
      // undo the file write (the new cert is valid either way).
      this.#log(`onRotate hook failed: ${(err as Error).message}`);
    }

    return { rotated: true, reason: onDisk == null ? 'initial-write' : 'cert-changed' };
  }

  #readIfExists (p: string): string | null {
    try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
  }
}

function writeAtomic (filePath: string, content: string, opts: WriteOpts = {}) {
  const tmp = filePath + '.tmp.' + process.pid + '.' + Date.now();
  fs.writeFileSync(tmp, content, opts);
  fs.renameSync(tmp, filePath);
}

function sha256 (s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

/**
 * Spawn `scriptPath` with env vars PRYV_CERT_HOSTNAME, PRYV_CERT_PATH and
 * PRYV_CERT_KEYPATH. Returns { exitCode, stdout, stderr, durationMs };
 * exitCode is 124 when killed on timeout, 127 when the spawn fails.
 * Non-zero exits do NOT throw: the caller logs and moves on
 * (script failure is non-fatal). Throws when scriptPath is not absolute.
 *
 * @param opts.scriptPath
 * @param opts.hostname
 * @param opts.certPath
 * @param opts.keyPath
 * @param [opts.timeoutMs=30000]
 */
async function runRotateScript ({ scriptPath, hostname, certPath, keyPath, timeoutMs = 30000 }: { scriptPath: string; hostname: string; certPath: string; keyPath: string; timeoutMs?: number }) {
  const { spawn } = require('node:child_process');
  if (!path.isAbsolute(scriptPath)) {
    throw new Error(`onRotateScript must be an absolute path, got ${scriptPath}`);
  }
  const started = Date.now();
  const child = spawn(scriptPath, [], {
    env: {
      ...process.env,
      PRYV_CERT_HOSTNAME: hostname,
      PRYV_CERT_PATH: certPath,
      PRYV_CERT_KEYPATH: keyPath
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => stdout.push(c));
  child.stderr.on('data', (c: Buffer) => stderr.push(c));

  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  const exitCode = await new Promise<number>(resolve => {
    child.on('close', (code: number | null, signal: string | null) => resolve(signal === 'SIGKILL' ? 124 : (code ?? 0)));
    child.on('error', () => resolve(127));
  });
  clearTimeout(timer);

  return {
    exitCode,
    stdout: Buffer.concat(stdout).toString('utf8'),
    stderr: Buffer.concat(stderr).toString('utf8'),
    durationMs: Date.now() - started
  };
}

export { FileMaterializer, runRotateScript };
