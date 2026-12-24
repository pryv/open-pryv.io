/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import crypto from 'node:crypto';
import net from 'node:net';
import type { X509Certificate } from 'node:crypto';
import { HOST_LABELS, requestPemDer, certMatchesKey } from './NodeKey.ts';
/**
 * The renewal of a node certificate: the request a core sends to the CA
 * holder (`POST /system/admin/cores/cert`) and the checks both sides make.
 * Pure: no file, no network, no clock unless given.
 *
 * A core renews with a new key: it sends a certificate request for that key,
 * with its current certificate, signed (ECDSA-SHA256) by its current node
 * key over
 *   'pryv-cert-renew-v1' \n coreId \n sha256hex(request DER) \n
 *   fingerprint(current certificate) \n ts \n nonce \n caHost
 * where `caHost` is the host of the URL the request is sent to: a request
 * made for another host is refused by the CA holder. The answer (the new
 * certificate and the CA certificate) is public material, checked by the core
 * against the CA it already trusts.
 */

export const RENEW_PROTOCOL_VERSION = 1;
export const RENEW_PATH = '/system/admin/cores/cert';
/** A renewal is due once this share of the certificate's own lifetime has passed. */
export const RENEW_AFTER_ELAPSED = 1 / 3;
/** Under this much validity left, the warning becomes an error (logged daily). */
export const URGENT_REMAINING_MS = 7 * 24 * 60 * 60 * 1000;
/** How far in the future the start of a received certificate's validity may be (the CA holder's clock ahead). */
export const NOT_BEFORE_SKEW_MS = 5 * 60 * 1000;

const SIGN_LABEL = 'pryv-cert-renew-v1';
const COREID_MAX = 253;
const MAX_CERT_PEM_BYTES = 8192;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SIG_RE = /^[A-Za-z0-9_-]{16,200}$/;
const CERT_PEM = /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/;

/** The body of `POST /system/admin/cores/cert`. */
export interface RenewalRequest {
  v: number;
  coreId: string;
  /** The core's current node certificate. */
  certPem: string;
  /** The certificate request for its new key. */
  csrPem: string;
  /** Epoch ms. */
  ts: number;
  nonce: string;
  /** ECDSA-SHA256 (DER) by the current node key over `signatureInput`, base64url. */
  sig: string;
}

/** The host a renewal request is made for: the host (and port, when not the default) of the CA holder's URL, lowercased. */
export function caHostOf (url: string): string {
  return new URL(url).host.toLowerCase();
}

/** What the renewal request's signature covers, one field per line after the protocol label. */
export function signatureInput ({ coreId, csrDer, certFingerprint, ts, nonce, caHost }: { coreId: string; csrDer: Buffer; certFingerprint: string; ts: number; nonce: string; caHost: string }): string {
  const csrHash = crypto.createHash('sha256').update(csrDer).digest('hex');
  return [SIGN_LABEL, coreId, csrHash, certFingerprint, String(ts), nonce, caHost].join('\n');
}

/**
 * Build a renewal request (the core's side), signed by its current node key.
 *
 * @param opts.coreId
 * @param opts.certPem - the current node certificate
 * @param opts.keyPem - its private key
 * @param opts.csrPem - the request for the new key
 * @param opts.caUrl - the CA holder's URL (its host is signed)
 * @param [opts.now=Date.now()]
 */
export function createRenewalRequest ({ coreId, certPem, keyPem, csrPem, caUrl, now = Date.now() }: { coreId: string; certPem: string; keyPem: string; csrPem: string; caUrl: string; now?: number }): RenewalRequest {
  const csrDer = requestPemDer(csrPem);
  if (csrDer == null) throw new Error('CertRenewal.createRenewalRequest: csrPem is not one PEM certificate request');
  const cert = new crypto.X509Certificate(certPem);
  const nonce = crypto.randomBytes(16).toString('base64url');
  const input = signatureInput({ coreId, csrDer, certFingerprint: cert.fingerprint256, ts: now, nonce, caHost: caHostOf(caUrl) });
  const sig = crypto.sign('sha256', Buffer.from(input, 'utf8'), crypto.createPrivateKey(keyPem)).toString('base64url');
  return { v: RENEW_PROTOCOL_VERSION, coreId, certPem, csrPem, ts: now, nonce, sig };
}

/** Why a body is not a renewal request, or null: every field of its shape. Nothing is verified here. */
export function renewalShapeProblem (body: unknown): string | null {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return 'the body is not an object';
  const b = body as Record<string, unknown>;
  if (b.v !== RENEW_PROTOCOL_VERSION) return `v must be ${RENEW_PROTOCOL_VERSION}`;
  if (typeof b.coreId !== 'string' || b.coreId.length > COREID_MAX || !HOST_LABELS.test(b.coreId)) return 'coreId is not a core id';
  if (typeof b.certPem !== 'string' || b.certPem.length > MAX_CERT_PEM_BYTES || !CERT_PEM.test(b.certPem.trim() + '\n')) {
    return 'certPem is not one PEM certificate';
  }
  if (requestPemDer(b.csrPem) == null) return 'csrPem is not one PEM certificate request';
  if (!Number.isSafeInteger(b.ts)) return 'ts is not a time in milliseconds';
  if (typeof b.nonce !== 'string' || !NONCE_RE.test(b.nonce)) return 'nonce is not a base64url nonce';
  if (typeof b.sig !== 'string' || !SIG_RE.test(b.sig)) return 'sig is not a base64url signature';
  return null;
}

/**
 * The host among `caHosts` the request's signature verifies for, with the
 * public key of `cert`, or null.
 */
export function signedForHost (body: RenewalRequest, cert: X509Certificate, caHosts: string[]): string | null {
  const csrDer = requestPemDer(body.csrPem);
  if (csrDer == null) return null;
  const sig = Buffer.from(body.sig, 'base64url');
  for (const caHost of caHosts) {
    const input = signatureInput({ coreId: body.coreId, csrDer, certFingerprint: cert.fingerprint256, ts: body.ts, nonce: body.nonce, caHost });
    try {
      if (crypto.verify('sha256', Buffer.from(input, 'utf8'), cert.publicKey, sig)) return caHost;
    } catch { /* a malformed signature does not verify */ }
  }
  return null;
}

/**
 * The names a node certificate carries, in the shape the cluster CA issues
 * them (`ClusterCA.signCsr`): the core id, at most one other host name and at
 * most one IP address. Anything else: `{ problem }`.
 */
export function namesOf (cert: X509Certificate, coreId: string): { ip: string | null; hostname: string | null } | { problem: string } {
  const entries = (cert.subjectAltName ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  let ip: string | null = null;
  let hostname: string | null = null;
  let hasCoreId = false;
  for (const entry of entries) {
    if (entry.startsWith('DNS:')) {
      const name = entry.slice(4);
      if (name === coreId) { hasCoreId = true; continue; }
      if (hostname != null || !HOST_LABELS.test(name)) return { problem: 'its names are not the ones this CA issues' };
      hostname = name;
    } else if (entry.startsWith('IP Address:')) {
      const address = entry.slice('IP Address:'.length);
      if (ip != null || net.isIP(address) === 0) return { problem: 'its names are not the ones this CA issues' };
      ip = address;
    } else {
      return { problem: 'its names are not the ones this CA issues' };
    }
  }
  if (!hasCoreId) return { problem: `it does not name the core id ${coreId}` };
  return { ip, hostname };
}

/** Validity of a node certificate at `now`, and what it calls for. */
export interface CertTiming {
  notBefore: number;
  notAfter: number;
  lifetimeMs: number;
  remainingMs: number;
  expired: boolean;
  /** At most 2/3 of its lifetime left: renew. */
  renewDue: boolean;
  /** At most 1/3 of its lifetime left: a warning. */
  warn: boolean;
  /** Under 7 days left (or expired): an error. */
  urgent: boolean;
}

export function certTiming (cert: X509Certificate, now: number = Date.now()): CertTiming {
  const notBefore = Date.parse(cert.validFrom);
  const notAfter = Date.parse(cert.validTo);
  const lifetimeMs = Math.max(0, notAfter - notBefore);
  const remainingMs = notAfter - now;
  return {
    notBefore,
    notAfter,
    lifetimeMs,
    remainingMs,
    expired: remainingMs <= 0,
    renewDue: remainingMs <= lifetimeMs * (1 - RENEW_AFTER_ELAPSED),
    warn: remainingMs <= lifetimeMs * RENEW_AFTER_ELAPSED,
    urgent: remainingMs < URGENT_REMAINING_MS
  };
}

/** The certificates of a PEM text (one or more blocks: a CA rotation trusts the old CA and the new). */
export function caCertsOf (pemText: string): X509Certificate[] {
  const blocks = pemText.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  const out: X509Certificate[] = [];
  for (const pem of blocks) {
    try { out.push(new crypto.X509Certificate(pem)); } catch { /* not a certificate */ }
  }
  return out;
}

/** The CA among `cas` that issued and signed `cert`, or null. */
export function issuerAmong (cert: X509Certificate, cas: X509Certificate[]): X509Certificate | null {
  return cas.find((c) => cert.checkIssued(c) && cert.verify(c.publicKey)) ?? null;
}

/**
 * Check a node certificate this core received (a renewal answer, a reissue)
 * before it is installed: it parses, is issued and signed by one of the CA
 * certificates of `caCertPem` (the file this core trusts, one or more
 * blocks), names exactly `CN=<coreId>`, is for `keyPem` and is valid now (its
 * start up to 5 minutes ahead). The CA certificate of the answer, when given,
 * must be the one that issued it. Throws `<what> refused: ...`; returns the
 * certificate.
 */
export function checkReceivedCert ({ certPem, answerCaCertPem, caCertPem, coreId, keyPem, now = Date.now(), what = 'node certificate' }: {
  certPem: unknown; answerCaCertPem?: unknown; caCertPem: string; coreId: string; keyPem: string; now?: number; what?: string
}): X509Certificate {
  const refuse = (message: string): never => { throw new Error(`${what} refused: ${message}`); };
  if (typeof certPem !== 'string') return refuse('no node certificate');
  let cert: X509Certificate;
  try { cert = new crypto.X509Certificate(certPem); } catch { return refuse('the node certificate cannot be read'); }
  const trusted = caCertsOf(caCertPem);
  if (trusted.length === 0) return refuse('the cluster CA certificate of this core cannot be read');
  const caCert = issuerAmong(cert, trusted);
  if (caCert == null) return refuse('the node certificate is not issued by the cluster CA this core trusts');
  if (cert.subject !== `CN=${coreId}`) return refuse(`the node certificate is not for core ${coreId}`);
  if (!certMatchesKey(certPem, keyPem)) return refuse('the node certificate is not for the key this core generated');
  const from = Date.parse(cert.validFrom);
  const to = Date.parse(cert.validTo);
  if (!(Number.isFinite(from) && Number.isFinite(to) && from - NOT_BEFORE_SKEW_MS <= now && now < to)) {
    return refuse(`the node certificate is not valid now (${cert.validFrom} to ${cert.validTo})`);
  }
  if (answerCaCertPem !== undefined) {
    let answerCa: X509Certificate | null = null;
    try { answerCa = typeof answerCaCertPem === 'string' ? new crypto.X509Certificate(answerCaCertPem) : null; } catch { answerCa = null; }
    if (answerCa == null || answerCa.fingerprint256 !== caCert.fingerprint256) return refuse('the answer names another cluster CA than the one this core trusts');
  }
  return cert;
}
