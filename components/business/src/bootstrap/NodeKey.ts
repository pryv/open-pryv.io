/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { execFileSync } from 'node:child_process';
/**
 * A cluster node's own key and certificate request.
 *
 * The node key is generated where it is used (`createKeyAndRequest`), and
 * only a PKCS#10 certificate request leaves that host. The CA holder checks
 * a request (`checkRequest`) before signing it: its self-signature (the
 * sender holds the key), its subject (exactly `CN=<core id>`) and its key
 * (EC P-256). Whatever else a request asks for (extensions, other names) is
 * never copied: the signer sets the names and extensions itself.
 *
 * The request is parsed and its signature verified here, in node `crypto`,
 * rather than with `openssl req -verify`, whose exit status and messages on a
 * bad signature differ between openssl variants. openssl still creates the
 * key and the request (node `crypto` cannot write a certificate request).
 */

/** A core id or hostname: DNS labels (letters, digits, hyphens) separated by dots. */
export const HOST_LABELS = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** Largest certificate request accepted (a P-256 request is under 600 bytes). */
const MAX_REQUEST_PEM_BYTES = 8192;
// Padding only at the end: node's base64 decoder stops at the first `=`,
// openssl's does not, so a body with padding inside would be read as two
// different requests.
const REQUEST_PEM = /^-----BEGIN CERTIFICATE REQUEST-----\r?\n([A-Za-z0-9+/\r\n]+={0,2})\s*-----END CERTIFICATE REQUEST-----\s*$/;

// DER encodings of the object identifiers read in a request.
const OID_COMMON_NAME = Buffer.from('550403', 'hex'); // 2.5.4.3
const ECDSA_DIGESTS: Array<[Buffer, string]> = [
  [Buffer.from('2a8648ce3d040302', 'hex'), 'sha256'], // ecdsa-with-SHA256
  [Buffer.from('2a8648ce3d040303', 'hex'), 'sha384'], // ecdsa-with-SHA384
  [Buffer.from('2a8648ce3d040304', 'hex'), 'sha512'] // ecdsa-with-SHA512
];

export type RequestRefusal = 'malformed' | 'algorithm' | 'signature' | 'subject' | 'key-type';

export type RequestCheck =
  | { ok: true; der: Buffer; keyHash: string }
  | { ok: false; reason: RequestRefusal; message: string };

/**
 * Generate a P-256 node key and a certificate request for it, subject
 * `CN=<coreId>`. Returns both as PEM; nothing is left on disk (the key is
 * written by the caller, 0600).
 */
export function createKeyAndRequest ({ coreId }: { coreId: string }): { keyPem: string; csrPem: string } {
  if (typeof coreId !== 'string' || !HOST_LABELS.test(coreId)) {
    throw new Error(`createKeyAndRequest: invalid coreId ${JSON.stringify(coreId)}`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-nodekey-'));
  try {
    const keyPath = path.join(tmp, 'node.key');
    const csrPath = path.join(tmp, 'node.csr');
    openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath]);
    fs.chmodSync(keyPath, 0o600);
    openssl(['req', '-new', '-sha256', '-key', keyPath, '-out', csrPath, '-subj', `/CN=${coreId}`]);
    return {
      keyPem: fs.readFileSync(keyPath, 'utf8'),
      csrPem: fs.readFileSync(csrPath, 'utf8')
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Check a certificate request before it is signed: one PEM block, DER that
 * parses to the end, an ECDSA signature that verifies with the request's own
 * key, the subject exactly `CN=<coreId>`, the key EC P-256.
 * On success returns the request's DER (what a request hash is computed
 * over) and `keyHash`, the SHA-256 (hex) of its public key (SPKI DER).
 */
export function checkRequest (csrPem: unknown, { coreId }: { coreId: string }): RequestCheck {
  const refuse = (reason: RequestRefusal, message: string): RequestCheck => ({ ok: false, reason, message });
  if (typeof csrPem !== 'string' || csrPem.length > MAX_REQUEST_PEM_BYTES) return refuse('malformed', 'not a certificate request of a usable size');
  const der = requestPemDer(csrPem);
  if (der == null) return refuse('malformed', 'not exactly one PEM certificate request in canonical base64');

  let parsed: ParsedRequest;
  try {
    parsed = parseRequest(der);
  } catch (err) {
    return refuse('malformed', (err as Error).message);
  }
  if (parsed.digest == null) return refuse('algorithm', 'the request is not signed with ECDSA and SHA-2');

  let publicKey: KeyObject;
  try {
    publicKey = crypto.createPublicKey({ key: parsed.spki, format: 'der', type: 'spki' });
  } catch (err) {
    return refuse('malformed', 'unreadable public key: ' + (err as Error).message);
  }
  if (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    return refuse('key-type', 'the key is not EC P-256');
  }
  let signed = false;
  try {
    signed = crypto.verify(parsed.digest, parsed.tbs, publicKey, parsed.signature);
  } catch { /* a malformed signature does not verify */ }
  if (!signed) return refuse('signature', 'the request\'s self-signature does not verify');
  if (parsed.commonName == null || parsed.commonName !== coreId) {
    return refuse('subject', `the subject is not exactly CN=${coreId}`);
  }
  return { ok: true, der, keyHash: publicKeyHash(publicKey) };
}

/**
 * The DER of a PEM certificate request, or null: one block of a usable size,
 * its body canonical base64 (padding at the end only, the DER encoding back
 * to exactly the body without its line breaks), so that every decoder reads
 * the same bytes. `checkRequest` and the join request's MAC both read the
 * request through this.
 */
export function requestPemDer (csrPem: unknown): Buffer | null {
  if (typeof csrPem !== 'string' || csrPem.length > MAX_REQUEST_PEM_BYTES) return null;
  const m = REQUEST_PEM.exec(csrPem.trim() + '\n');
  if (m == null) return null;
  const body = m[1].replace(/[\r\n]/g, '');
  const der = Buffer.from(body, 'base64');
  if (der.length === 0 || der.toString('base64') !== body) return null;
  return der;
}

/** The canonical PEM of a certificate request's DER (base64 in lines of 64): what the signer is given. */
export function requestPemOf (der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return '-----BEGIN CERTIFICATE REQUEST-----\n' + lines.join('\n') + '\n-----END CERTIFICATE REQUEST-----\n';
}

/** True when `keyPem` is the private key of the certificate `certPem`; false on anything unreadable. */
export function certMatchesKey (certPem: string, keyPem: string): boolean {
  try {
    return new crypto.X509Certificate(certPem).checkPrivateKey(crypto.createPrivateKey(keyPem));
  } catch {
    return false;
  }
}

/** SHA-256 (hex) of a public key's SPKI DER: the key's identity in the node certificate ledger. */
export function publicKeyHash (publicKey: KeyObject): string {
  return crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

/**
 * Run openssl with captured output; throws a descriptive error on non-zero
 * exit. Swallowing stderr unless the command fails keeps the test output
 * clean while preserving diagnostics when something goes wrong.
 */
export function openssl (args: string[]): void {
  try {
    execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err: unknown) {
    const e = err as { stderr?: Buffer | string; message?: string };
    const stderr = e.stderr ? e.stderr.toString() : '';
    throw new Error(`openssl ${args[0]} failed: ${e.message ?? String(err)}\n${stderr}`);
  }
}

// --- DER reading (the few structures of a PKCS#10 request) ---

interface ParsedRequest {
  tbs: Buffer;
  digest: string | null;
  signature: Buffer;
  spki: Buffer;
  /** The value of the subject's only attribute when it is a common name alone, else null. */
  commonName: string | null;
}

interface Tlv { tag: number; start: number; contentStart: number; end: number }

/** One DER element at `offset`, inside `[offset, limit)`: single-byte tags, definite lengths only. */
function readTlv (buf: Buffer, offset: number, limit: number): Tlv {
  if (offset + 2 > limit) throw new Error('truncated DER');
  const tag = buf[offset];
  let len = buf[offset + 1];
  let contentStart = offset + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 3 || contentStart + n > limit) throw new Error('unsupported DER length');
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | buf[contentStart + i];
    contentStart += n;
  }
  const end = contentStart + len;
  if (end > limit) throw new Error('truncated DER');
  return { tag, start: offset, contentStart, end };
}

function expectTag (tlv: Tlv, tag: number, what: string): Tlv {
  if (tlv.tag !== tag) throw new Error(`malformed request: ${what}`);
  return tlv;
}

/** The parts of a CertificationRequest (RFC 2986) this module checks. */
function parseRequest (der: Buffer): ParsedRequest {
  const outer = expectTag(readTlv(der, 0, der.length), 0x30, 'not a SEQUENCE');
  if (outer.end !== der.length) throw new Error('malformed request: trailing bytes');

  const info = expectTag(readTlv(der, outer.contentStart, outer.end), 0x30, 'request info');
  const alg = expectTag(readTlv(der, info.end, outer.end), 0x30, 'signature algorithm');
  const sig = expectTag(readTlv(der, alg.end, outer.end), 0x03, 'signature');
  if (sig.end !== outer.end) throw new Error('malformed request: trailing elements');
  if (sig.end - sig.contentStart < 2 || der[sig.contentStart] !== 0) throw new Error('malformed request: signature bits');

  const algOid = expectTag(readTlv(der, alg.contentStart, alg.end), 0x06, 'algorithm identifier');
  const algBytes = der.subarray(algOid.contentStart, algOid.end);
  const digest = ECDSA_DIGESTS.find(([oid]) => oid.equals(algBytes))?.[1] ?? null;

  const version = expectTag(readTlv(der, info.contentStart, info.end), 0x02, 'version');
  if (version.end - version.contentStart !== 1 || der[version.contentStart] !== 0) throw new Error('malformed request: version');
  const subject = expectTag(readTlv(der, version.end, info.end), 0x30, 'subject');
  const spki = expectTag(readTlv(der, subject.end, info.end), 0x30, 'public key');

  return {
    tbs: der.subarray(info.start, info.end),
    digest,
    signature: der.subarray(sig.contentStart + 1, sig.end),
    spki: der.subarray(spki.start, spki.end),
    commonName: soleCommonName(der, subject)
  };
}

/** The subject's value when it is one RDN holding one common name (UTF8String or PrintableString), else null. */
function soleCommonName (der: Buffer, subject: Tlv): string | null {
  if (subject.contentStart === subject.end) return null;
  const rdn = readTlv(der, subject.contentStart, subject.end);
  if (rdn.tag !== 0x31 || rdn.end !== subject.end) return null;
  const atv = readTlv(der, rdn.contentStart, rdn.end);
  if (atv.tag !== 0x30 || atv.end !== rdn.end) return null;
  const oid = readTlv(der, atv.contentStart, atv.end);
  if (oid.tag !== 0x06 || !OID_COMMON_NAME.equals(der.subarray(oid.contentStart, oid.end))) return null;
  const value = readTlv(der, oid.end, atv.end);
  if ((value.tag !== 0x0c && value.tag !== 0x13) || value.end !== atv.end) return null;
  return der.subarray(value.contentStart, value.end).toString('utf8');
}
