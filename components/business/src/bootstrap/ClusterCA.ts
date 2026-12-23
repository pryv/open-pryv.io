/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { HOST_LABELS, checkRequest, createKeyAndRequest, openssl, requestPemOf } from './NodeKey.ts';
const require = createRequire(import.meta.url);
/**
 * Cluster CA and node-cert issuance.
 *
 * `bin/bootstrap.js init-ca-holder` generates, once, a self-signed cluster
 * CA (`ensure()`) whose private key lives only on that core's filesystem
 * (never in PlatformDB): that core is the CA holder. It signs node
 * certificate requests (`signCsr`, the names and lifetime set by the
 * caller, never taken from the request); `issueNodeCert` creates a key and
 * a request here and signs it. Neither ever creates a CA.
 *
 * We shell out to openssl for the actual X.509 work (keygen + CSR + sign)
 * because Node's built-in `crypto` module can generate keys and parse
 * certificates but cannot sign them. The openssl binary is a standard
 * system dep on any Pryv.io host (already required for TLS in production).
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');

const DEFAULT_CA_VALIDITY_DAYS = 3650; // 10 years
/** Default of `cluster.ca.nodeCertDays`, the lifetime of a node certificate. */
const DEFAULT_NODE_CERT_DAYS = 365;
const MAX_NODE_CERT_DAYS = 3650;
const CA_SUBJECT = '/CN=pryv-cluster-ca';

/** A node certificate signed by the cluster CA, with what the node certificate ledger records of it. */
export interface IssuedNodeCert {
  certPem: string;
  /** Hex, as `X509Certificate.serialNumber`. */
  serial: string;
  /** SHA-256 of the DER, `AA:BB:...` (`X509Certificate.fingerprint256`). */
  fingerprint: string;
  /** Epoch ms. */
  notAfter: number;
  /** SHA-256 (hex) of the certificate's public key (SPKI DER). */
  keyHash: string;
}

/**
 * Why a `cluster.ca.nodeCertDays` value is not usable, or null. Unset is the
 * default; otherwise a whole number of days from 1 to 3650 (a number, or its
 * digits from an environment override).
 */
function nodeCertDaysProblem (value: unknown): string | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_NODE_CERT_DAYS) {
    return `cluster.ca.nodeCertDays must be a whole number of days from 1 to ${MAX_NODE_CERT_DAYS} (the lifetime of the node ` +
      `certificates this core signs as the CA holder), got ${JSON.stringify(value)}`;
  }
  return null;
}

/** `cluster.ca.nodeCertDays` as a number of days (the default when unset); throws on an unusable value. */
function nodeCertDaysFromConfig (value: unknown): number {
  const problem = nodeCertDaysProblem(value);
  if (problem != null) throw new Error(problem);
  return value == null || value === '' ? DEFAULT_NODE_CERT_DAYS : Number(value);
}

class ClusterCA {
  dir: string;
  caKeyPath: string;
  caCertPath: string;
  caValidityDays: number;
  nodeValidityDays: number;

  /**
   * @param opts.dir - directory where ca.key and ca.crt live (a ca.srl
   *   written by an earlier release is no longer read).
   *   The private key never leaves this directory; it is written with 0600
   *   permissions (the directory, when created here, with 0700). Callers are
   *   responsible for backing this directory up.
   * @param [opts.caValidityDays=3650]
   * @param [opts.nodeValidityDays=365] - lifetime of the node certificates
   *   signed here (`cluster.ca.nodeCertDays`)
   */
  constructor ({ dir, caValidityDays = DEFAULT_CA_VALIDITY_DAYS, nodeValidityDays = DEFAULT_NODE_CERT_DAYS }: { dir: string; caValidityDays?: number; nodeValidityDays?: number; }) {
    if (!dir) throw new Error('ClusterCA: dir is required');
    this.dir = dir;
    this.caKeyPath = path.join(dir, 'ca.key');
    this.caCertPath = path.join(dir, 'ca.crt');
    this.caValidityDays = caValidityDays;
    this.nodeValidityDays = nodeValidityDays;
  }

  /**
   * Generate the cluster CA if ca.key or ca.crt is missing. Safe to call
   * repeatedly. Returns whether the CA was created by this call, and the
   * CA cert path.
   */
  ensure () {
    if (fs.existsSync(this.caKeyPath) && fs.existsSync(this.caCertPath)) {
      return { created: false, caCertPath: this.caCertPath };
    }
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });

    openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', this.caKeyPath]);
    fs.chmodSync(this.caKeyPath, 0o600);

    // An explicit config, so the CA's extensions do not depend on the host's
    // openssl.cnf: a CA that may sign end-entity certs only (pathlen 0).
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-clusterca-'));
    try {
      const cnfPath = path.join(tmp, 'ca.cnf');
      fs.writeFileSync(cnfPath, CA_CONFIG);
      openssl([
        'req', '-x509', '-new',
        '-config', cnfPath,
        '-extensions', 'pryv_ca',
        '-key', this.caKeyPath,
        '-days', String(this.caValidityDays),
        '-out', this.caCertPath,
        '-subj', CA_SUBJECT
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    return { created: true, caCertPath: this.caCertPath };
  }

  /**
   * Read the CA public cert as a PEM string. Used to include the CA in the
   * bootstrap bundle so new cores can verify peer certs.
   */
  getCACertPem () {
    if (!fs.existsSync(this.caCertPath)) {
      throw new Error(`CA cert not found at ${this.caCertPath}; call ensure() first`);
    }
    return fs.readFileSync(this.caCertPath, 'utf8');
  }

  /**
   * Issue a node cert signed by the cluster CA, for a key generated here:
   * `createKeyAndRequest` then `signCsr` (same names, same checks). Throws
   * when the CA (ca.key and ca.crt) is missing: only `ensure()` creates it.
   * The cert's SAN covers the core id, its hostname (for hostname-based
   * peer verification) and its IP when given (for direct-IP deployments and
   * loopback dev setups). Throws on a core id, hostname or IP that is not
   * one valid name or address.
   *
   * Returns the cert and private key as PEM strings. Nothing is written to
   * the CA directory.
   *
   * @param opts.coreId - e.g. 'core-b'. Used as the CN and as a DNS SAN.
   * @param [opts.ip=null] - optional IP SAN (e.g. '1.2.3.4').
   * @param [opts.hostname=null] - optional extra hostname SAN (e.g. 'core-b.mc.example.com').
   */
  issueNodeCert ({ coreId, ip = null, hostname = null }: { coreId: string; ip?: string | null; hostname?: string | null }): { certPem: string; keyPem: string } {
    this._checkSigning('issueNodeCert', { coreId, ip, hostname });
    const { keyPem, csrPem } = createKeyAndRequest({ coreId });
    const { certPem } = this.signCsr({ csrPem, coreId, ip, hostname });
    return { certPem, keyPem };
  }

  /**
   * Sign a node certificate request with the cluster CA. The request must
   * pass `checkRequest` (self-signature, subject exactly `CN=<coreId>`, EC
   * P-256 key); the names (SAN: the core id, `hostname` and `ip` when given)
   * and the extensions come from the caller and `buildSanExtfile`, never
   * from the request. Lifetime: `days`, else `nodeValidityDays`. Serial: 128
   * random bits (no serial file: several processes may sign at once).
   * Throws when the CA is missing (only `ensure()` creates it), on an
   * invalid name or address, and on a refused request.
   *
   * @param opts.csrPem - PEM certificate request
   * @param opts.coreId - its required CN, and a DNS SAN
   * @param [opts.ip=null] - IP SAN
   * @param [opts.hostname=null] - extra DNS SAN
   * @param [opts.days] - lifetime in days (default: `nodeValidityDays`)
   */
  signCsr ({ csrPem, coreId, ip = null, hostname = null, days }: { csrPem: string; coreId: string; ip?: string | null; hostname?: string | null; days?: number }): IssuedNodeCert {
    this._checkSigning('signCsr', { coreId, ip, hostname });
    const validityDays = days ?? this.nodeValidityDays;
    const daysProblem = nodeCertDaysProblem(validityDays);
    if (daysProblem != null) throw new Error('signCsr: ' + daysProblem);
    const check = checkRequest(csrPem, { coreId });
    if (!check.ok) throw new Error(`signCsr: certificate request refused (${check.reason}): ${check.message}`);

    // All cert work happens in a temp dir so the CA directory only holds
    // the CA key + cert.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-nodecert-'));
    try {
      const csrPath = path.join(tmp, 'node.csr');
      const certPath = path.join(tmp, 'node.crt');
      const extPath = path.join(tmp, 'node.ext');
      // The checked bytes, re-encoded: openssl never reads the text as given.
      fs.writeFileSync(csrPath, requestPemOf(check.der));
      fs.writeFileSync(extPath, buildSanExtfile({ coreId, ip, hostname }));
      openssl([
        'x509', '-req',
        '-in', csrPath,
        '-CA', this.caCertPath,
        '-CAkey', this.caKeyPath,
        '-set_serial', randomSerial(),
        '-days', String(validityDays),
        '-sha256',
        '-out', certPath,
        '-extfile', extPath
      ]);
      const certPem = fs.readFileSync(certPath, 'utf8');
      const x509 = new crypto.X509Certificate(certPem);
      return {
        certPem,
        serial: x509.serialNumber,
        fingerprint: x509.fingerprint256,
        notAfter: Date.parse(x509.validTo),
        keyHash: check.keyHash
      };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** The checks before any signing: names usable in a certificate, the CA present (never created here). */
  _checkSigning (op: string, { coreId, ip, hostname }: { coreId: string; ip: string | null; hostname: string | null }): void {
    if (!coreId) throw new Error(`${op}: coreId is required`);
    // They go into the certificate's subject and the openssl extfile: a
    // newline or a separator there would add lines or names of its own.
    if (!HOST_LABELS.test(coreId)) throw new Error(`${op}: invalid coreId ${JSON.stringify(coreId)}`);
    if (hostname != null && !HOST_LABELS.test(hostname)) throw new Error(`${op}: invalid hostname ${JSON.stringify(hostname)}`);
    if (ip != null && net.isIP(ip) === 0) throw new Error(`${op}: invalid ip ${JSON.stringify(ip)}`);
    // Never creates the CA: a CA made here would sign a certificate the
    // platform's cores refuse (only `ensure()`, i.e. init-ca-holder, creates it).
    if (!fs.existsSync(this.caKeyPath) || !fs.existsSync(this.caCertPath)) {
      throw new Error(`${op}: no cluster CA in ${this.dir} (${this.caKeyPath} and ${this.caCertPath} are needed); ` +
        `it is created by ensure() (\`bin/bootstrap.js init-ca-holder\`), never by ${op}`);
    }
  }
}

/** A positive 128-bit serial number, in decimal (read the same by every openssl variant). */
function randomSerial (): string {
  const bytes = crypto.randomBytes(16);
  if (bytes.every((b: number) => b === 0)) bytes[15] = 1;
  return BigInt('0x' + bytes.toString('hex')).toString();
}

/** `req` config of the cluster CA: its subject comes from `-subj`. */
const CA_CONFIG = [
  '[req]',
  'distinguished_name = dn',
  'prompt = no',
  '[dn]',
  // LibreSSL refuses an empty section; `-subj` sets the same name anyway.
  'CN = pryv-cluster-ca',
  '[pryv_ca]',
  'basicConstraints = critical, CA:TRUE, pathlen:0',
  'keyUsage = critical, keyCertSign, cRLSign',
  'subjectKeyIdentifier = hash',
  ''
].join('\n');

/**
 * Extensions of a node cert: an end entity (never a CA), for TLS on both
 * sides of an inter-core connection (a core is server and client), with
 * its names in the SAN. ECDSA keys sign, so digitalSignature only.
 */
function buildSanExtfile ({ coreId, ip, hostname }: { coreId: string; ip?: string | null; hostname?: string | null }): string {
  const sans = [`DNS:${coreId}`];
  if (hostname != null && hostname !== coreId) sans.push(`DNS:${hostname}`);
  if (ip != null) sans.push(`IP:${ip}`);
  return [
    `subjectAltName = ${sans.join(', ')}`,
    'basicConstraints = critical, CA:FALSE',
    'keyUsage = critical, digitalSignature',
    'extendedKeyUsage = serverAuth, clientAuth',
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid, issuer',
    ''
  ].join('\n');
}

export default ClusterCA;
export { ClusterCA, DEFAULT_NODE_CERT_DAYS, nodeCertDaysProblem, nodeCertDaysFromConfig };
