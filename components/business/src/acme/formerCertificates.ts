/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import fs from 'node:fs';
import path from 'node:path';
import { X509Certificate, createPrivateKey, createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { splitCertChain, hostnameToDirName } from './certUtils.ts';

/**
 * The former certificates of the platform, as copied aside after an exposure
 * of their private keys (`fullchain.pem` + `privkey.pem`, one folder per
 * hostname as under `letsEncrypt.tlsDir`), and whether one may be revoked:
 * never the certificate stored as live for its hostname, never one served
 * from this core's disk, never one whose hostname has no live certificate
 * yet (the new issuance has not happened: revoking would revoke what the
 * cores serve). Reads only; never prints a key.
 */

const CHAIN_FILE = 'fullchain.pem';
const KEY_FILE = 'privkey.pem';

type X509 = X509Certificate;

export type FormerCertificate = {
  /** The folder it was read from. */
  dir: string;
  certPem: string;
  keyPem: string;
  /** Serial number, hex, upper case (as `X509Certificate.serialNumber`). */
  serial: string;
  /** Its DNS names (subject alternative names, and the common name). */
  names: string[];
  /** Not after, Unix ms. */
  notAfter: number;
};

export type RevocationVerdict = { action: 'revoke' } | { action: 'expired' } | { action: 'refuse'; reason: string };

function leafOf (pem: string): X509 {
  return new X509Certificate(splitCertChain(pem).leafPem);
}

function namesOf (cert: X509): string[] {
  const names = new Set<string>();
  for (const part of (cert.subjectAltName ?? '').split(',')) {
    const entry = part.trim();
    if (entry.startsWith('DNS:')) names.add(entry.slice(4));
  }
  for (const line of (cert.subject ?? '').split('\n')) {
    if (line.startsWith('CN=')) names.add(line.slice(3));
  }
  return [...names].sort();
}

function spki (key: KeyObject): Buffer {
  return key.export({ type: 'spki', format: 'der' });
}

/** The certificate of `folder` (its `fullchain.pem` and `privkey.pem`), or why it cannot be used. */
function readOne (folder: string): FormerCertificate | string {
  const keyPath = path.join(folder, KEY_FILE);
  if (!fs.existsSync(keyPath)) return `${folder}: ${CHAIN_FILE} without ${KEY_FILE} (the revocation is signed with the certificate's own key)`;
  let cert: X509;
  let certPem: string;
  try {
    certPem = fs.readFileSync(path.join(folder, CHAIN_FILE), 'utf8');
    cert = leafOf(certPem);
  } catch (err) {
    return `${folder}: ${CHAIN_FILE} is not a PEM certificate (${err instanceof Error ? err.message : String(err)})`;
  }
  let keyPem: string;
  try {
    keyPem = fs.readFileSync(keyPath, 'utf8');
    if (!spki(createPublicKey(createPrivateKey(keyPem))).equals(spki(cert.publicKey))) {
      return `${folder}: ${KEY_FILE} is not the key of the certificate in ${CHAIN_FILE}`;
    }
  } catch (err) {
    return `${folder}: ${KEY_FILE} is not a private key this tool reads (${err instanceof Error ? err.message : String(err)})`;
  }
  return { dir: folder, certPem, keyPem, serial: cert.serialNumber, names: namesOf(cert), notAfter: Date.parse(cert.validTo) };
}

/**
 * The certificates set aside in `dir`: its own `fullchain.pem` (with
 * `privkey.pem` beside it), else those of its subfolders, one level down.
 * `problems`: a folder whose files cannot be used, or nothing found.
 * `leftOut`: the entries of `dir` that are not read (not a folder, a
 * symbolic link included, or a folder without `fullchain.pem`), so that none
 * is skipped without a word.
 */
export function readFormerCertificates (dir: string): { certificates: FormerCertificate[]; problems: string[]; leftOut: string[] } {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { certificates: [], problems: [`${dir}: not a folder`], leftOut: [] };
  const leftOut: string[] = [];
  let folders: string[];
  if (fs.existsSync(path.join(dir, CHAIN_FILE))) {
    folders = [dir];
  } else {
    folders = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory()) leftOut.push(`${e.name} (not a folder)`);
      else if (!fs.existsSync(path.join(dir, e.name, CHAIN_FILE))) leftOut.push(`${e.name} (no ${CHAIN_FILE})`);
      else folders.push(path.join(dir, e.name));
    }
  }
  if (folders.length === 0) return { certificates: [], problems: [`${dir}: no ${CHAIN_FILE} in it nor in its subfolders`], leftOut };
  const certificates: FormerCertificate[] = [];
  const problems: string[] = [];
  for (const folder of folders) {
    const read = readOne(folder);
    if (typeof read === 'string') problems.push(read);
    else certificates.push(read);
  }
  return { certificates, problems, leftOut };
}

/** Whether two certificates are the same one: same DER, or same serial from the same issuer. */
function sameCertificate (a: X509, b: X509): boolean {
  return a.raw.equals(b.raw) || (a.serialNumber === b.serialNumber && a.issuer === b.issuer);
}

export type ServedFile = { path: string; certPem: string };

function codeOf (err: unknown): string {
  return (err as { code?: unknown })?.code != null ? String((err as { code?: unknown }).code) : (err instanceof Error ? err.message : String(err));
}

/**
 * The certificates this core serves from its disk: the `fullchain.pem` of
 * every subfolder of `tlsDir` (what the certificate engine writes; a
 * symbolic link to a folder followed), and `certFile` (`http.ssl.certFile`,
 * the copy the workers read) when set. A file that does not exist is not
 * served; one that exists but cannot be read (permissions, a folder in its
 * place) is a `problem`: what this core serves cannot be told.
 */
export function servedFiles (tlsDir: string, certFile: string | null): { files: ServedFile[]; problems: string[] } {
  const files: ServedFile[] = [];
  const problems: string[] = [];
  const read = (file: string, what: string) => {
    try {
      files.push({ path: file, certPem: fs.readFileSync(file, 'utf8') });
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') problems.push(`cannot read ${what} ${file} (${codeOf(err)}): what this core serves cannot be told`);
    }
  };
  let names: string[] = [];
  try { names = fs.readdirSync(tlsDir); } catch { /* no tlsDir: nothing served from it */ }
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    const folder = path.join(tlsDir, name);
    let isFolder = false;
    try { isFolder = fs.statSync(folder).isDirectory(); } catch { /* a broken link: nothing served from it */ }
    if (isFolder) read(path.join(folder, CHAIN_FILE), 'the served certificate');
  }
  if (certFile != null && certFile !== '') read(certFile, 'http.ssl.certFile');
  return { files, problems };
}

/** The file this core serves `hostname` from (`<tlsDir>/<folder of hostname>/fullchain.pem`). */
export function servedFileOf (tlsDir: string, hostname: string): string {
  return path.join(tlsDir, hostnameToDirName(hostname), CHAIN_FILE);
}

/**
 * Whether `former` may be revoked, against the certificates of the platform
 * store (`live`: each hostname's certificate) and what this core serves
 * (`served`, and `servedFileOf` for the file a stored hostname is served
 * from). An expired one is not revoked (nothing left to revoke), whatever
 * else. Refused: one whose names have no live certificate (none issued
 * since, or a name the platform no longer has), one that is live or served,
 * one compared with a live certificate that cannot be read, and one with a
 * live certificate whose served file is not found on this core (what this
 * core serves cannot be told: run the tool where the certificate is served).
 */
export function revocationVerdict (former: FormerCertificate, live: Array<{ hostname: string; certPem: string }>, { served, servedFileOf, nowMs = Date.now() }: { served: ServedFile[]; servedFileOf: (hostname: string) => string; nowMs?: number }): RevocationVerdict {
  if (former.notAfter < nowMs) return { action: 'expired' };
  const cert = leafOf(former.certPem);
  const covering = live.filter((l) => former.names.includes(l.hostname));
  if (covering.length === 0) {
    return {
      action: 'refuse',
      reason: `no certificate of the platform store is for ${former.names.join(', ')}: the new certificate is not issued yet (revoking this one would revoke what the cores serve), ` +
        `or the name is no longer the platform's (revoke it with an ACME client of your own; move its folder out of ${path.dirname(former.dir)} to revoke the others)`
    };
  }
  for (const l of live) {
    let stored: X509;
    try {
      stored = leafOf(l.certPem);
    } catch {
      if (covering.includes(l)) return { action: 'refuse', reason: `the stored certificate of ${l.hostname} (tls-cert/${l.hostname}) cannot be read: this one cannot be told apart from it` };
      continue;
    }
    if (sameCertificate(cert, stored)) {
      return { action: 'refuse', reason: `it is the certificate stored as live for ${l.hostname} (tls-cert/${l.hostname}): only a former certificate is revoked` };
    }
  }
  for (const l of covering) {
    const file = servedFileOf(l.hostname);
    if (!served.some((s) => s.path === file)) {
      return {
        action: 'refuse',
        reason: `cannot tell what this core serves for ${l.hostname}: ${file} not found (run the tool on a core that serves the certificate, with its configuration; ` +
          `when the folders set aside hold certificates of several hostnames served by different cores, move this one's folder out of ${path.dirname(former.dir)} ` +
          'and revoke it from the core that serves it)'
      };
    }
  }
  for (const s of served) {
    try {
      if (sameCertificate(cert, leafOf(s.certPem))) return { action: 'refuse', reason: `this core still serves it (${s.path}): revoke it once every core serves the new certificate` };
    } catch {
      // a file this core cannot parse is not served either
    }
  }
  return { action: 'revoke' };
}
