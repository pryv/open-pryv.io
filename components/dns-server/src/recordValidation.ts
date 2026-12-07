/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Validation for stored DNS records (the PlatformDB / config `staticEntries`
 * shape: a subdomain key and an object with `a` / `aaaa` / `cname` / `txt` /
 * `mx` / `caa`), and for the bare domain's row (`@`: `a` / `aaaa` / `txt` /
 * `mx` / `caa` / `ns` / `soa`). One source of truth used by every write path
 * (admin route, Platform wrapper, the records CLI, runtime updates) and at
 * refresh/serve time, so a record of the wrong shape is rejected where it
 * enters rather than throwing deep inside the wire encoder.
 */

import { isIPv4, isIPv6 } from 'node:net';

/** A character-string in a TXT record is at most 255 octets (RFC 1035 section 3.3.14). */
export const MAX_CHARACTER_STRING = 255;

/** Upper bound on a single TXT value before it is split into character-strings. */
export const MAX_TXT_BYTES = 2048;

/**
 * Upper bounds on the number of values a stored entry may carry: per key
 * (`a`, `aaaa`, `txt`) and for all keys of one subdomain together. The wire
 * encoder's cost grows faster than linearly with the record count of an
 * answer, and a UDP answer truncates long before these numbers anyway.
 */
export const MAX_VALUES_PER_KEY = 32;
export const MAX_VALUES_PER_SUBDOMAIN = 64;

/** Upper bound on the MX, CAA and NS records of one name. */
export const MAX_MX = 16;
export const MAX_CAA = 16;
export const MAX_NS = 16;

/** The name of the bare domain's row in the platform store. */
export const APEX = '@';

/** CAA flags: 0, or 128 (issuer critical, RFC 8659 section 4.1). */
const CAA_FLAGS = [0, 128];
const CAA_TAGS = ['issue', 'issuewild', 'iodef'];
/** A CAA value: at most 255 octets of printable ASCII. */
const MAX_CAA_VALUE = 255;
// eslint-disable-next-line no-control-regex
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
/**
 * A CAA issuer parameter: `tag = value`, the tag letters and digits with
 * inner hyphens, blanks around `=` (RFC 8659 section 4.2).
 */
const CAA_PARAM_RE = /^[A-Za-z0-9](?:-*[A-Za-z0-9])*[ \t]*=[ \t]*[\x21-\x3a\x3c-\x7e]*$/;
/** What the wire encoder needs of a CAA tag: 1 to 255 printable ASCII characters (its length is one octet). */
const CAA_ENCODABLE_TAG = /^[\x21-\x7e]{1,255}$/;
/** A CAA record's data is at most 65535 octets: flags and tag length take 2. */
const MAX_CAA_DATA = 65533;

/** The SOA fields the bare domain's row may set; `primary` and `serial` are generated. */
const SOA_OVERRIDES = ['admin', 'refresh', 'retry', 'expiration', 'minimum'];
const MAX_SOA_NUMBER = 2147483647;

export type MxRecord = { priority: number; exchange: string };
export type CaaRecord = { flags?: number; tag: string; value: string };
export type SoaOverride = { admin?: string; refresh?: number; retry?: number; expiration?: number; minimum?: number };

/** A DNS name label is at most 63 octets; the whole name at most 253 presentation octets. */
const MAX_LABEL = 63;
const MAX_NAME = 253;

/** Subdomain / host labels: lowercase letters, digits, hyphen, underscore. */
const LABEL_RE = /^[a-z0-9_-]+$/;

/** A built dns2 answer object, enumerated across the record types this server emits. */
export type EncodableAnswer = {
  type: number;
  name?: string;
  address?: string;
  domain?: string;
  data?: string | Array<string | Buffer>;
  ns?: string;
  exchange?: string;
  priority?: number;
  primary?: string;
  admin?: string;
  serial?: number;
  refresh?: number;
  retry?: number;
  expiration?: number;
  minimum?: number;
  flags?: number;
  tag?: string;
  value?: string;
};

const KNOWN_KEYS = ['a', 'aaaa', 'cname', 'txt', 'mx', 'caa'];
const APEX_RECORD_KEYS = ['a', 'aaaa', 'txt', 'mx', 'caa', 'ns', 'soa'];
/** `updatedAt` (ms): stamped by the server on every write of the bare domain's row (the SOA serial). */
const APEX_KEYS = [...APEX_RECORD_KEYS, 'updatedAt'];

/**
 * True when every label of `name` is lowercase LDH-plus-underscore, no label
 * exceeds 63 octets and the whole name is at most 253 octets. Used for both
 * subdomain keys and CNAME targets.
 */
function isValidName (name: string): boolean {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_NAME) return false;
  const labels = name.split('.');
  for (const label of labels) {
    if (label.length === 0 || label.length > MAX_LABEL) return false;
    if (!LABEL_RE.test(label)) return false;
  }
  return true;
}

export function isValidSubdomain (subdomain: unknown): boolean {
  return typeof subdomain === 'string' && isValidName(subdomain);
}

function asArray (v: string | string[]): string[] {
  return Array.isArray(v) ? v : [v];
}

/** A host name an MX or NS record may point to: a valid name, never an IP literal. */
function isHostName (name: unknown): boolean {
  return typeof name === 'string' && isValidName(name) && !isIPv4(name) && !isIPv6(name);
}

/**
 * Validate a stored DNS record entry. Returns a list of human-readable
 * problems; an empty list means the entry is valid. Every present key must be
 * one of `a` / `aaaa` / `cname` / `txt` / `mx` / `caa`, at least one must be
 * present, and each value must match its type. A name with a `cname` holds no
 * `mx` nor `caa` (RFC 1034 section 3.6.2); a `cname` next to `a`, `aaaa` or
 * `txt` is still accepted (earlier versions wrote such rows) and the name
 * then answers the CNAME alone. The bare domain's row (`@`) has its own shape: see
 * `validateApexRecord`.
 */
export function validateDnsRecord (subdomain: unknown, records: unknown): string[] {
  if (subdomain === APEX) return validateApexRecord(records);
  const errors: string[] = [];
  if (!isValidSubdomain(subdomain)) {
    errors.push('subdomain must be lowercase letters, digits, hyphen or underscore (labels <= 63, total <= 253)');
  }
  if (records == null || typeof records !== 'object' || Array.isArray(records)) {
    errors.push('records must be an object');
    return errors;
  }
  const rec = records as Record<string, unknown>;
  const keys = Object.keys(rec);
  const unknown = keys.filter((k) => !KNOWN_KEYS.includes(k));
  if (unknown.length > 0) {
    errors.push(`unknown record key(s): ${unknown.join(', ')} (allowed: ${KNOWN_KEYS.join(', ')})`);
  }
  if (keys.filter((k) => KNOWN_KEYS.includes(k)).length === 0) {
    errors.push(`no recognised record data (expected one of: ${KNOWN_KEYS.join(', ')})`);
  }
  if (rec.cname != null && (rec.mx != null || rec.caa != null)) {
    errors.push('a name with a cname holds no other record: mx and caa are refused next to it');
  }
  // An empty list says "none" at the bare domain only (over the files); on a
  // name it would store a row without data.
  for (const key of ['mx', 'caa']) {
    if (Array.isArray(rec[key]) && (rec[key] as unknown[]).length === 0) {
      errors.push(`${key} must hold at least one record (an empty list is accepted at the bare domain only); leave the key out instead`);
    }
  }
  validateValues(rec, errors, rec.cname != null ? 1 : 0);
  if (rec.cname != null) {
    if (typeof rec.cname !== 'string' || !isValidName(rec.cname)) errors.push('cname must be a valid host name');
  }
  return errors;
}

/**
 * Validate the bare domain's row (`@`): `a`, `aaaa`, `txt`, `mx`, `caa` as
 * for any name (an empty list is a value: "none"), `ns` (1 to 16 host names),
 * `soa` (the fields `admin`, `refresh`, `retry`, `expiration`, `minimum`;
 * `primary` and `serial` are generated) and `updatedAt` (set by the server).
 * No `cname`: the bare domain holds the zone's NS and SOA.
 */
export function validateApexRecord (records: unknown): string[] {
  const errors: string[] = [];
  if (records == null || typeof records !== 'object' || Array.isArray(records)) {
    errors.push('records must be an object');
    return errors;
  }
  const rec = records as Record<string, unknown>;
  const keys = Object.keys(rec);
  const unknown = keys.filter((k) => !APEX_KEYS.includes(k));
  if (unknown.length > 0) {
    errors.push(`unknown record key(s) for the bare domain: ${unknown.join(', ')} (allowed: ${APEX_RECORD_KEYS.join(', ')})`);
  }
  if (keys.filter((k) => APEX_RECORD_KEYS.includes(k)).length === 0) {
    errors.push(`no recognised record data (expected one of: ${APEX_RECORD_KEYS.join(', ')})`);
  }
  validateValues(rec, errors, 0);
  if (rec.ns != null) {
    if (!Array.isArray(rec.ns)) errors.push('ns must be an array of host names');
    else if (rec.ns.length === 0 || rec.ns.length > MAX_NS) errors.push(`ns must hold 1 to ${MAX_NS} host names (got ${rec.ns.length})`);
    else for (const v of rec.ns) if (!isHostName(v)) errors.push(`ns: ${JSON.stringify(v)} is not a host name`);
  }
  if (rec.soa != null) {
    if (typeof rec.soa !== 'object' || Array.isArray(rec.soa)) {
      errors.push('soa must be an object');
    } else {
      const soa = rec.soa as Record<string, unknown>;
      for (const key of Object.keys(soa)) {
        if (!SOA_OVERRIDES.includes(key)) {
          errors.push(key === 'primary' || key === 'serial'
            ? `soa.${key} is generated and cannot be set`
            : `unknown soa field: ${key} (allowed: ${SOA_OVERRIDES.join(', ')})`);
        }
      }
      if (soa.admin != null && !isSoaAdmin(soa.admin)) errors.push('soa.admin must be a mail address or its DNS form (hostmaster.example.org)');
      for (const key of ['refresh', 'retry', 'expiration', 'minimum']) {
        const v = soa[key];
        if (v != null && !(Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_SOA_NUMBER)) {
          errors.push(`soa.${key} must be a whole number of seconds from 0 to ${MAX_SOA_NUMBER}`);
        }
      }
    }
  }
  if (rec.updatedAt != null && !(Number.isInteger(rec.updatedAt) && (rec.updatedAt as number) >= 0)) {
    errors.push('updatedAt must be a time in milliseconds');
  }
  return errors;
}

/** An SOA mailbox: `user@host` or its DNS form `user.host`. */
function isSoaAdmin (v: unknown): boolean {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_NAME) return false;
  const at = v.indexOf('@');
  if (at < 0) return isValidName(v.toLowerCase());
  const local = v.slice(0, at);
  return /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/.test(local) && isValidName(v.slice(at + 1).toLowerCase());
}

/**
 * Problems of one MX list: at most 16 records `{ priority, exchange }` (an
 * empty list is refused on a name by `validateDnsRecord`), priority
 * 0 to 65535, exchange a host name; or the null MX `{ priority: 0, exchange:
 * "." }` alone ("this name receives no mail", RFC 7505).
 */
export function mxProblems (mx: unknown): string[] {
  if (!Array.isArray(mx)) return ['mx must be an array of { priority, exchange }'];
  if (mx.length > MAX_MX) return [`mx may hold at most ${MAX_MX} records (got ${mx.length})`];
  const errors: string[] = [];
  for (const entry of mx) {
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push('mx: each record must be an object { priority, exchange }');
      continue;
    }
    const { priority, exchange, ...rest } = entry as Record<string, unknown>;
    if (Object.keys(rest).length > 0) errors.push(`mx: unknown field(s) ${Object.keys(rest).join(', ')}`);
    if (!(Number.isInteger(priority) && (priority as number) >= 0 && (priority as number) <= 65535)) {
      errors.push('mx: priority must be a whole number from 0 to 65535');
    }
    if (exchange === '.') {
      if (mx.length !== 1 || priority !== 0) errors.push('mx: the null MX (exchange ".") must be the only MX, with priority 0');
    } else if (!isHostName(exchange)) {
      errors.push(`mx: exchange ${JSON.stringify(exchange)} is not a host name`);
    }
  }
  return errors;
}

/**
 * Problems of one CAA list: at most 16 records `{ flags?, tag, value }` (an
 * empty list is refused on a name by `validateDnsRecord`), flags 0
 * or 128, tag `issue` / `issuewild` / `iodef`, value at most 255 octets of
 * printable ASCII: for `issue` / `issuewild` an issuer domain with optional
 * `; name=value` parameters, or `;` (no CA may issue); for `iodef` a
 * `mailto:` or `https:` URL (RFC 8659 section 4).
 */
export function caaProblems (caa: unknown): string[] {
  if (!Array.isArray(caa)) return ['caa must be an array of { flags, tag, value }'];
  if (caa.length > MAX_CAA) return [`caa may hold at most ${MAX_CAA} records (got ${caa.length})`];
  const errors: string[] = [];
  for (const entry of caa) {
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push('caa: each record must be an object { flags, tag, value }');
      continue;
    }
    const { flags, tag, value, ...rest } = entry as Record<string, unknown>;
    if (Object.keys(rest).length > 0) errors.push(`caa: unknown field(s) ${Object.keys(rest).join(', ')}`);
    if (flags != null && !CAA_FLAGS.includes(flags as number)) errors.push('caa: flags must be 0 or 128 (issuer critical)');
    if (typeof tag !== 'string' || !CAA_TAGS.includes(tag)) {
      errors.push(`caa: tag must be one of ${CAA_TAGS.join(', ')}`);
      continue;
    }
    if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_CAA_VALUE || !PRINTABLE_ASCII.test(value)) {
      errors.push(`caa: value must be at most ${MAX_CAA_VALUE} characters of printable ASCII`);
      continue;
    }
    if (tag === 'iodef') {
      if (!isIodefUrl(value)) errors.push('caa: an iodef value is a mailto: or https: URL');
    } else if (caaIssuer(value) === undefined) {
      errors.push(`caa: ${JSON.stringify(value)} is not an issuer domain with optional "; name=value" parameters, nor ";"`);
    }
  }
  return errors;
}

/**
 * Why one CAA record of a core's files (`dns.records.root.caa`) cannot be
 * served, or null. The files are the operator's own and earlier releases
 * served any tag and flags they held (`issuemail`, `contactemail`, a reserved
 * flag bit): only what the wire encoder needs is checked here. The platform
 * store keeps the strict validation of `caaProblems`.
 */
export function fileCaaProblem (entry: unknown): string | null {
  if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) return 'a CAA record is an object { flags, tag, value }';
  const { flags, tag, value } = entry as Record<string, unknown>;
  if (flags != null && !(Number.isInteger(flags) && (flags as number) >= 0 && (flags as number) <= 255)) return 'flags must be a whole number from 0 to 255';
  if (typeof tag !== 'string' || !CAA_ENCODABLE_TAG.test(tag)) return 'tag must be 1 to 255 printable ASCII characters';
  if (typeof value !== 'string' || Buffer.byteLength(tag + value, 'utf8') > MAX_CAA_DATA) return 'value must be a string (tag and value at most 65533 octets)';
  return null;
}

/**
 * The bare domain's row as a client may write it: `updatedAt` is the
 * server's (the time of the write, the SOA serial), so a value sent by the
 * client is dropped before anything reads it. Other names are returned as
 * given.
 */
export function withoutServerFields (subdomain: unknown, records: unknown): unknown {
  if (subdomain !== APEX || records == null || typeof records !== 'object' || Array.isArray(records)) return records;
  const rest: Record<string, unknown> = { ...(records as Record<string, unknown>) };
  delete rest.updatedAt;
  return rest;
}

function isIodefUrl (value: string): boolean {
  if (!/^(mailto|https):/i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'mailto:' ? url.pathname.includes('@') : url.hostname !== '';
  } catch {
    return false;
  }
}

/**
 * The issuer domain of an `issue` / `issuewild` value (lowercased), null for
 * a value that names no CA (`;`, or parameters only), undefined when the
 * value is not of that form.
 */
export function caaIssuer (value: string): string | null | undefined {
  const semi = value.indexOf(';');
  const domainPart = (semi < 0 ? value : value.slice(0, semi)).trim().toLowerCase();
  if (semi >= 0) {
    const params = value.slice(semi + 1).split(';').map((p) => p.trim()).filter((p) => p !== '');
    if (!params.every((p) => CAA_PARAM_RE.test(p))) return undefined;
  }
  if (domainPart === '') return semi >= 0 ? null : undefined;
  return isValidName(domainPart) && !isIPv4(domainPart) ? domainPart : undefined;
}

/**
 * Checks the `a`, `aaaa`, `txt`, `mx`, `caa` values of an entry and the
 * count of values per key and per name; `base` counts values the caller
 * already holds (a cname).
 */
function validateValues (rec: Record<string, unknown>, errors: string[], base: number): void {
  // Count first: an oversized list is refused as a whole, without a problem
  // per value.
  let total = base;
  const tooMany = new Set<string>();
  for (const key of ['a', 'aaaa', 'txt']) {
    const v = rec[key];
    if (v == null || !isStringOrStringArray(v)) continue;
    const count = asArray(v as string | string[]).length;
    total += count;
    if (count > MAX_VALUES_PER_KEY) {
      tooMany.add(key);
      errors.push(`${key} may hold at most ${MAX_VALUES_PER_KEY} values (got ${count})`);
    }
  }
  for (const key of ['mx', 'caa']) {
    if (Array.isArray(rec[key])) total += (rec[key] as unknown[]).length;
  }
  if (total > MAX_VALUES_PER_SUBDOMAIN) {
    errors.push(`a subdomain may hold at most ${MAX_VALUES_PER_SUBDOMAIN} values in all (got ${total})`);
  }
  if (rec.mx != null) errors.push(...mxProblems(rec.mx));
  if (rec.caa != null) errors.push(...caaProblems(rec.caa));

  if (rec.a != null) {
    if (!isStringOrStringArray(rec.a)) errors.push('a must be a string or array of strings');
    else if (!tooMany.has('a')) for (const v of asArray(rec.a as string | string[])) if (!isIPv4(v)) errors.push(`a: '${v}' is not an IPv4 address`);
  }
  if (rec.aaaa != null) {
    if (!isStringOrStringArray(rec.aaaa)) errors.push('aaaa must be a string or array of strings');
    else if (!tooMany.has('aaaa')) for (const v of asArray(rec.aaaa as string | string[])) if (!isIPv6(v)) errors.push(`aaaa: '${v}' is not an IPv6 address`);
  }
  if (rec.txt != null) {
    if (!isStringOrStringArray(rec.txt)) {
      errors.push('txt must be a string or array of strings');
    } else if (!tooMany.has('txt')) {
      for (const v of asArray(rec.txt as string | string[])) {
        if (Buffer.byteLength(v, 'utf8') > MAX_TXT_BYTES) errors.push(`txt value exceeds ${MAX_TXT_BYTES} bytes`);
      }
    }
  }
}

function isStringOrStringArray (v: unknown): boolean {
  if (typeof v === 'string') return true;
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/**
 * Split a TXT value into <= 255-octet character-strings (RFC 1035 section
 * 3.3.14). The split is on the UTF-8 bytes and each chunk stays a Buffer:
 * re-decoding a chunk to a string would turn a multibyte character cut at the
 * boundary into replacement characters and grow the chunk past 255 octets.
 * A character-string is binary data, so the concatenated chunks are exactly
 * the value's bytes.
 */
export function toCharacterStrings (value: string): Buffer[] {
  const buf = Buffer.from(value, 'utf8');
  const chunks: Buffer[] = [];
  for (let i = 0; i < buf.length; i += MAX_CHARACTER_STRING) {
    chunks.push(buf.subarray(i, i + MAX_CHARACTER_STRING));
  }
  if (chunks.length === 0) chunks.push(buf); // empty value: one empty character-string
  return chunks;
}

/**
 * Normalise a stored DNS row before it is validated: lowercase the subdomain,
 * the CNAME target, the MX exchanges and the NS names, and strip one trailing
 * dot from each (the zone-file
 * form of an absolute name). Both forms are valid DNS and were accepted by
 * earlier versions, so a row written that way keeps resolving. Anything that
 * is not a string is returned unchanged for the validator to refuse.
 */
export function normalizeStoredRecord (subdomain: unknown, records: unknown): { subdomain: unknown; records: unknown } {
  const normName = (n: string): string => {
    const lower = n.toLowerCase();
    return lower.endsWith('.') ? lower.slice(0, -1) : lower;
  };
  const sub = typeof subdomain === 'string' ? normName(subdomain) : subdomain;
  let rec = records;
  if (records != null && typeof records === 'object' && !Array.isArray(records)) {
    const given = records as Record<string, unknown>;
    const out: Record<string, unknown> = { ...given };
    if (typeof given.cname === 'string') out.cname = normName(given.cname);
    // MX exchanges and NS names the same way (the null MX "." stays).
    if (Array.isArray(given.mx)) {
      out.mx = given.mx.map((m) => (m != null && typeof m === 'object' && typeof (m as MxRecord).exchange === 'string' && (m as MxRecord).exchange !== '.')
        ? { ...(m as MxRecord), exchange: normName((m as MxRecord).exchange) }
        : m);
    }
    if (Array.isArray(given.ns)) out.ns = given.ns.map((n) => (typeof n === 'string' ? normName(n) : n));
    rec = out;
  }
  return { subdomain: sub, records: rec };
}

/** One TXT character-string as the wire encoder takes it: a string or Buffer of at most 255 octets. */
function isCharacterString (s: unknown): boolean {
  if (Buffer.isBuffer(s)) return s.length <= MAX_CHARACTER_STRING;
  return typeof s === 'string' && Buffer.byteLength(s, 'utf8') <= MAX_CHARACTER_STRING;
}

/**
 * Serve-time shape check on a built dns2 answer object: the fields the wire
 * encoder will touch must be the right primitive type (and IP addresses must
 * parse), so a stray record is skipped rather than throwing mid-encode. Types
 * not produced by this server pass through unchecked.
 */
export function isEncodableAnswer (answer: EncodableAnswer): boolean {
  // dns2 Packet.TYPE values (RFC 1035 section 3.2.2).
  switch (answer.type) {
    case 0x01: // A
      return typeof answer.address === 'string' && isIPv4(answer.address);
    case 0x1c: // AAAA
      return typeof answer.address === 'string' && isIPv6(answer.address);
    case 0x05: // CNAME
      return typeof answer.domain === 'string' && answer.domain.length > 0;
    case 0x10: // TXT
      return (typeof answer.data === 'string' && Buffer.byteLength(answer.data, 'utf8') <= MAX_CHARACTER_STRING) ||
        (Array.isArray(answer.data) && answer.data.every(isCharacterString));
    case 0x02: // NS
      return typeof answer.ns === 'string' && answer.ns.length > 0;
    case 0x0f: // MX
      return typeof answer.exchange === 'string' && Number.isInteger(answer.priority);
    case 0x06: // SOA
      return typeof answer.primary === 'string' && typeof answer.admin === 'string' &&
        [answer.serial, answer.refresh, answer.retry, answer.expiration, answer.minimum]
          .every((n) => Number.isFinite(n));
    case 0x101: // CAA: one octet of flags, one of tag length (the store accepts flags 0 / 128 only, the files any octet)
      return fileCaaProblem(answer) === null;
    default:
      return true;
  }
}
