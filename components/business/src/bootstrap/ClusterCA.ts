/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Cluster CA and node-cert issuance.
 *
 * `bin/bootstrap.js init-ca-holder` generates, once, a self-signed cluster
 * CA (`ensure()`) whose private key lives only on that core's filesystem
 * (never in PlatformDB): that core is the CA holder. `new-core`, run there,
 * signs a node cert for each new core (`issueNodeCert`, which never creates
 * a CA).
 *
 * We shell out to openssl for the actual X.509 work (keygen + CSR + sign)
 * because Node's built-in `crypto` module can generate keys and parse
 * certificates but cannot sign them. The openssl binary is a standard
 * system dep on any Pryv.io host (already required for TLS in production).
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const net = require('node:net');

/** A core id or hostname: DNS labels (letters, digits, hyphens) separated by dots. */
const HOST_LABELS = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

const DEFAULT_CA_VALIDITY_DAYS = 3650; // 10 years
const DEFAULT_NODE_VALIDITY_DAYS = 365; // 1 year
const CA_SUBJECT = '/CN=pryv-cluster-ca';

class ClusterCA {
  dir: string;
  caKeyPath: string;
  caCertPath: string;
  caSerialPath: string;
  caValidityDays: number;
  nodeValidityDays: number;

  /**
   * @param opts.dir - directory where ca.key, ca.crt and ca.srl live.
   *   The private key never leaves this directory; it is written with 0600
   *   permissions (the directory, when created here, with 0700). Callers are
   *   responsible for backing this directory up.
   * @param [opts.caValidityDays=3650]
   * @param [opts.nodeValidityDays=365]
   */
  constructor ({ dir, caValidityDays = DEFAULT_CA_VALIDITY_DAYS, nodeValidityDays = DEFAULT_NODE_VALIDITY_DAYS }: { dir: string; caValidityDays?: number; nodeValidityDays?: number; }) {
    if (!dir) throw new Error('ClusterCA: dir is required');
    this.dir = dir;
    this.caKeyPath = path.join(dir, 'ca.key');
    this.caCertPath = path.join(dir, 'ca.crt');
    this.caSerialPath = path.join(dir, 'ca.srl');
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
   * Issue a node cert signed by the cluster CA. Throws when the CA (ca.key
   * and ca.crt) is missing: only `ensure()` creates it.
   * The cert's SAN covers the core id, its hostname (for hostname-based
   * peer verification) and its IP when given (for direct-IP deployments and
   * loopback dev setups). Throws on a core id, hostname or IP that is not
   * one valid name or address.
   *
   * Returns the cert and private key as PEM strings. Nothing is written to
   * the CA directory except a serial-number bookkeeping file (openssl needs
   * a serial per signing).
   *
   * @param opts.coreId - e.g. 'core-b'. Used as the CN and as a DNS SAN.
   * @param [opts.ip=null] - optional IP SAN (e.g. '1.2.3.4').
   * @param [opts.hostname=null] - optional extra hostname SAN (e.g. 'core-b.mc.example.com').
   */
  issueNodeCert ({ coreId, ip = null, hostname = null }: { coreId: string; ip?: string | null; hostname?: string | null }): { certPem: string; keyPem: string } {
    if (!coreId) throw new Error('issueNodeCert: coreId is required');
    // They go into the certificate's subject and the openssl extfile: a
    // newline or a separator there would add lines or names of its own.
    if (!HOST_LABELS.test(coreId)) throw new Error(`issueNodeCert: invalid coreId ${JSON.stringify(coreId)}`);
    if (hostname != null && !HOST_LABELS.test(hostname)) throw new Error(`issueNodeCert: invalid hostname ${JSON.stringify(hostname)}`);
    if (ip != null && net.isIP(ip) === 0) throw new Error(`issueNodeCert: invalid ip ${JSON.stringify(ip)}`);
    // Never creates the CA: a CA made here would sign a certificate the
    // platform's cores refuse (only `ensure()`, i.e. init-ca-holder, creates it).
    if (!fs.existsSync(this.caKeyPath) || !fs.existsSync(this.caCertPath)) {
      throw new Error(`issueNodeCert: no cluster CA in ${this.dir} (${this.caKeyPath} and ${this.caCertPath} are needed); ` +
        'it is created by ensure() (`bin/bootstrap.js init-ca-holder`), never by issueNodeCert');
    }

    // All cert work happens in a temp dir so the CA directory only holds
    // the CA key + cert (and openssl's serial file).
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-nodecert-'));
    try {
      const keyPath = path.join(tmp, 'node.key');
      const csrPath = path.join(tmp, 'node.csr');
      const certPath = path.join(tmp, 'node.crt');
      const extPath = path.join(tmp, 'node.ext');

      openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath]);
      fs.chmodSync(keyPath, 0o600);

      openssl([
        'req', '-new',
        '-key', keyPath,
        '-out', csrPath,
        '-subj', `/CN=${coreId}`
      ]);

      fs.writeFileSync(extPath, buildSanExtfile({ coreId, ip, hostname }));

      openssl([
        'x509', '-req',
        '-in', csrPath,
        '-CA', this.caCertPath,
        '-CAkey', this.caKeyPath,
        '-CAcreateserial', '-CAserial', this.caSerialPath,
        '-days', String(this.nodeValidityDays),
        '-out', certPath,
        '-extfile', extPath
      ]);

      return {
        certPem: fs.readFileSync(certPath, 'utf8'),
        keyPem: fs.readFileSync(keyPath, 'utf8')
      };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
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

/**
 * Run openssl with captured output; throws a descriptive error on non-zero
 * exit. Swallowing stderr unless the command fails keeps the test output
 * clean while preserving diagnostics when something goes wrong.
 */
function openssl (args: string[]): void {
  try {
    execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err: unknown) {
    const e = err as { stderr?: Buffer | string; message?: string };
    const stderr = e.stderr ? e.stderr.toString() : '';
    throw new Error(`openssl ${args[0]} failed: ${e.message ?? String(err)}\n${stderr}`);
  }
}

export default ClusterCA;
export { ClusterCA };
