/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Request-validation on the raw wire buffer, per RFC 1035 section 4.
 *
 * The embedded DNS server validates every incoming message here BEFORE any
 * full decoder sees it. The goals are strict input conformance, a hard bound
 * on the work any single request can cause, and a classification the caller
 * maps to one of: no reply, a header-only error reply, a question-echoing
 * REFUSED, or a normal answer. Name parsing always terminates: compression
 * pointers must move strictly backwards and the hop count is capped.
 *
 * EDNS(0) (RFC 6891) is supported at its minimum: a query's OPT record is
 * located in the additional section and checked, and its fields are handed to
 * the caller, which then adds an OPT to the response (RFC 6891 section 7).
 * Options are walked for framing but otherwise ignored.
 */

/** DNS response codes used in classifications (RFC 1035 section 4.1.1). */
export const RCODE_FORMERR = 1;
export const RCODE_NOTIMP = 4;
export const RCODE_REFUSED = 5;
/** Extended RCODE BADVERS (RFC 6891 section 6.1.3): 16, beyond the 4 header bits. */
export const RCODE_BADVERS = 16;

/** TYPE OPT (RFC 6891 section 6.1.1). */
export const TYPE_OPT = 41;

/** The only EDNS version this server implements (RFC 6891 section 6.1.3). */
const EDNS_VERSION = 0;

/** OPCODE QUERY (RFC 1035 section 4.1.1); the only opcode this server serves. */
const OPCODE_QUERY = 0;

/** QCLASS IN (RFC 1035 section 3.2.4); the only class this server serves. */
const QCLASS_IN = 1;

/**
 * Smallest legal DNS message is a 12-octet header. The upper bound is the
 * conventional safe EDNS payload size (1232 octets, the size this server
 * advertises in its own OPT): a query is a single question plus at most one
 * OPT, so a larger message is not something a conformant client sends.
 */
const MIN_MESSAGE = 12;
const MAX_MESSAGE = 1232;

/** Label and name limits (RFC 1035 section 2.3.4 / 3.1); the name limit is in wire octets, terminator included. */
const MAX_LABEL = 63;
const MAX_NAME = 255;

/** Compression-pointer safety: at most this many pointer hops per name. */
const MAX_POINTER_HOPS = 16;

/** The two high bits of a length octet select the label type (RFC 1035 section 4.1.4). */
const LABEL_MASK = 0xc0;
const LABEL_NORMAL = 0x00;
const LABEL_POINTER = 0xc0;

/** The dot octet; a label that contains one is refused (it cannot be a hostname label). */
const DOT = 0x2e;

export type WireHeader = { id: number; opcode: number; rd: number };

/**
 * The fields of a query's OPT record this server uses (RFC 6891 section
 * 6.1.2 / 6.1.3): the requestor's UDP payload size (CLASS), and from the TTL
 * the EDNS version and the DO bit.
 */
export type EdnsQuery = { udpPayloadSize: number; version: number; do: boolean };

export type WireResult =
  /** Drop silently: no reply at all. */
  | { kind: 'ignore'; reason: string }
  /**
   * Error reply (NOTIMP / FORMERR / BADVERS): header-only (qdcount 0), or
   * echoing the question when `rawQuestion` is set. `edns` is the query's
   * valid OPT (the reply then carries one), null otherwise.
   */
  | { kind: 'error'; rcode: number; reason: string; header: WireHeader; edns: EdnsQuery | null; rawQuestion?: Buffer }
  /** REFUSED echoing the question (class not IN, or a dot inside a label). */
  | { kind: 'refused'; reason: string; header: WireHeader; name: string; type: number; qclass: number; rawQuestion: Buffer; edns: EdnsQuery | null }
  /** A conformant single-question QUERY to dispatch. */
  | { kind: 'ok'; header: WireHeader; name: string; type: number; qclass: number; rawQuestion: Buffer; edns: EdnsQuery | null };

/** Outcome of looking for the query's OPT record. */
type OptScan =
  /** No OPT, or the sections before it could not be walked (then left alone, as before EDNS support). */
  | { kind: 'none' }
  | { kind: 'opt'; edns: EdnsQuery }
  /**
   * An OPT that breaks RFC 6891 (a second OPT is FORMERR per section 6.1.1):
   * FORMERR, and by this server's choice the reply carries no OPT, so the
   * client falls back to plain DNS.
   */
  | { kind: 'malformed'; reason: string };

/** Fixed RR fields after the owner name: TYPE, CLASS, TTL, RDLENGTH (RFC 1035 section 4.1.3). */
const RR_FIXED = 10;
/** An EDNS option header: OPTION-CODE and OPTION-LENGTH (RFC 6891 section 6.1.2). */
const OPTION_HEADER = 4;

type ParsedName =
  | { ok: true; name: string; endOffset: number; dotInLabel: boolean }
  | { ok: false };

type WalkedName =
  | { ok: true; endOffset: number; dotInLabel: boolean; labelCount: number }
  | { ok: false };

/**
 * Parse one domain name starting at `start`. Enforces every RFC 1035 wire
 * limit and guarantees termination. Returns the decoded name, the offset in
 * the buffer just past the name as it is written at `start` (so the caller can
 * read QTYPE/QCLASS and splice the raw question), and whether any label held a
 * dot octet. Returns `{ ok: false }` for any structural violation (the caller
 * maps that to FORMERR).
 */
export function parseName (buf: Buffer, start: number): ParsedName {
  const labels: string[] = [];
  const walked = walkName(buf, start, labels);
  if (!walked.ok) return walked;
  return { ok: true, name: labels.join('.'), endOffset: walked.endOffset, dotInLabel: walked.dotInLabel };
}

/**
 * Walk one domain name with the checks of `parseName`. Labels are decoded into
 * `labels` only when it is given; with null nothing is allocated (the records
 * skipped to reach the OPT) and `dotInLabel` stays false. `labelCount` 0
 * means the root name.
 */
function walkName (buf: Buffer, start: number, labels: string[] | null): WalkedName {
  let labelCount = 0;
  let offset = start;
  let nameOctets = 0;
  let hops = 0;
  let dotInLabel = false;
  let endOffset = -1; // offset past the name as written at `start`
  let segmentStart = start; // pointers must target strictly before this

  for (;;) {
    if (offset >= buf.length) return { ok: false };
    const len = buf[offset];
    const labelType = len & LABEL_MASK;

    if (len === 0) {
      offset++;
      if (endOffset === -1) endOffset = offset;
      break;
    }

    if (labelType === LABEL_NORMAL) {
      if (len > MAX_LABEL) return { ok: false };
      const from = offset + 1;
      const to = from + len;
      if (to > buf.length) return { ok: false };
      nameOctets += len + 1;
      // The 255-octet bound counts the terminating zero octet (RFC 1035 section 3.1).
      if (nameOctets + 1 > MAX_NAME) return { ok: false };
      labelCount++;
      if (labels != null) {
        const label = buf.subarray(from, to);
        if (label.includes(DOT)) dotInLabel = true;
        labels.push(label.toString('latin1'));
      }
      offset = to;
      continue;
    }

    if (labelType === LABEL_POINTER) {
      if (offset + 1 >= buf.length) return { ok: false };
      if (++hops > MAX_POINTER_HOPS) return { ok: false };
      const target = ((len & 0x3f) << 8) | buf[offset + 1];
      if (endOffset === -1) endOffset = offset + 2;
      // Target must be inside the message past the header AND strictly before
      // the start of the current segment: this forces every jump backwards, so
      // parsing cannot cycle.
      if (target < MIN_MESSAGE || target >= segmentStart) return { ok: false };
      segmentStart = target;
      offset = target;
      continue;
    }

    // Reserved label types 0x40 / 0x80.
    return { ok: false };
  }

  return { ok: true, endOffset, dotInLabel, labelCount };
}

/** True when the EDNS options in rdata [from, to) are framed exactly (RFC 6891 section 6.1.2). */
function optionsWellFramed (buf: Buffer, from: number, to: number): boolean {
  let offset = from;
  while (offset < to) {
    if (offset + OPTION_HEADER > to) return false;
    const length = buf.readUInt16BE(offset + 2);
    offset += OPTION_HEADER + length;
  }
  return offset === to;
}

/**
 * Look for the query's OPT record in the additional section. The question(s),
 * answer and authority records are walked (not interpreted) to reach it; each
 * step consumes at least one octet of the bounded buffer, so the walk is
 * bounded, and the names are walked without being decoded. When a section
 * before the OPT cannot be walked, the additional section is left alone as
 * before EDNS support (`none`). An OPT whose owner is not the root, whose
 * RDATA overruns the message or holds badly framed options, or a second OPT
 * (RFC 6891 section 6.1.1), is `malformed`.
 */
export function scanOpt (buf: Buffer, qdcount: number, ancount: number, nscount: number, arcount: number): OptScan {
  if (arcount === 0) return { kind: 'none' };
  let offset = MIN_MESSAGE;
  for (let i = 0; i < qdcount; i++) {
    const name = walkName(buf, offset, null);
    if (!name.ok || name.endOffset + 4 > buf.length) return { kind: 'none' };
    offset = name.endOffset + 4;
  }
  let found: EdnsQuery | null = null;
  const stop = (): OptScan => (found != null ? { kind: 'opt', edns: found } : { kind: 'none' });
  const records = ancount + nscount + arcount;
  for (let i = 0; i < records; i++) {
    const additional = i >= ancount + nscount;
    const name = walkName(buf, offset, null);
    if (!name.ok || name.endOffset + RR_FIXED > buf.length) return stop();
    const type = buf.readUInt16BE(name.endOffset);
    const rdlength = buf.readUInt16BE(name.endOffset + 8);
    const rdataStart = name.endOffset + RR_FIXED;
    const next = rdataStart + rdlength;
    // An OPT outside the additional section is not one (RFC 6891 section 6.1.1): skipped like any record.
    if (!additional || type !== TYPE_OPT) {
      if (next > buf.length) return stop();
      offset = next;
      continue;
    }
    if (found != null) return { kind: 'malformed', reason: 'opt-count' };
    if (name.labelCount !== 0) return { kind: 'malformed', reason: 'opt-owner' };
    if (next > buf.length) return { kind: 'malformed', reason: 'opt-rdata' };
    if (!optionsWellFramed(buf, rdataStart, next)) return { kind: 'malformed', reason: 'opt-option' };
    const ttl = buf.readUInt32BE(name.endOffset + 4);
    found = {
      udpPayloadSize: buf.readUInt16BE(name.endOffset + 2),
      version: (ttl >>> 16) & 0xff,
      do: ((ttl >>> 15) & 0x1) === 1
    };
    offset = next;
  }
  return stop();
}

/**
 * Classify a raw inbound DNS message. Pure: the UDP caller additionally drops
 * a datagram whose source port is 0 (see `isIgnorableUdpSource`).
 *
 * EDNS order (RFC 6891): a malformed OPT is FORMERR (section 6.1.1 for a
 * second OPT), and by this server's choice its reply carries no OPT, so the
 * client falls back to plain DNS; every other reply to a query with a valid
 * OPT carries one (section 7), error replies included. An EDNS version above
 * 0 is BADVERS (section 6.1.3) once the query is otherwise a conformant
 * QUERY, so its reply echoes the question; an earlier error (opcode, counts,
 * question) wins and its reply's OPT tells the client the version served.
 *
 * The OPT is looked for before the opcode and count checks because the
 * NOTIMP / FORMERR replies carry an OPT only when the query's OPT is valid,
 * and a malformed OPT takes precedence; the walk decodes no name.
 */
export function validateRequest (buf: Buffer): WireResult {
  if (buf.length < MIN_MESSAGE) return { kind: 'ignore', reason: 'short' };
  if (buf.length > MAX_MESSAGE) return { kind: 'ignore', reason: 'oversized' };

  const flags = buf.readUInt16BE(2);
  const qr = (flags >> 15) & 0x1;
  if (qr === 1) return { kind: 'ignore', reason: 'response' };

  const id = buf.readUInt16BE(0);
  const opcode = (flags >> 11) & 0xf;
  const rd = (flags >> 8) & 0x1;
  const header: WireHeader = { id, opcode, rd };

  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);
  const nscount = buf.readUInt16BE(8);
  const arcount = buf.readUInt16BE(10);
  // Answer and authority records are walked only to reach the OPT; never interpreted or echoed.
  const opt = scanOpt(buf, qdcount, ancount, nscount, arcount);
  if (opt.kind === 'malformed') {
    return { kind: 'error', rcode: RCODE_FORMERR, reason: opt.reason, header, edns: null };
  }
  const edns = opt.kind === 'opt' ? opt.edns : null;

  if (opcode !== OPCODE_QUERY) {
    return { kind: 'error', rcode: RCODE_NOTIMP, reason: 'opcode', header, edns };
  }

  if (qdcount !== 1) return { kind: 'error', rcode: RCODE_FORMERR, reason: 'qdcount', header, edns };
  if (arcount > 1) return { kind: 'error', rcode: RCODE_FORMERR, reason: 'arcount', header, edns };

  const parsed = parseName(buf, MIN_MESSAGE);
  if (!parsed.ok) return { kind: 'error', rcode: RCODE_FORMERR, reason: 'qname', header, edns };

  // QTYPE + QCLASS follow the name.
  if (parsed.endOffset + 4 > buf.length) {
    return { kind: 'error', rcode: RCODE_FORMERR, reason: 'question', header, edns };
  }
  const type = buf.readUInt16BE(parsed.endOffset);
  const qclass = buf.readUInt16BE(parsed.endOffset + 2);
  const rawQuestion = Buffer.from(buf.subarray(MIN_MESSAGE, parsed.endOffset + 4));

  if (edns != null && edns.version > EDNS_VERSION) {
    return { kind: 'error', rcode: RCODE_BADVERS, reason: 'edns-version', header, edns, rawQuestion };
  }
  if (qclass !== QCLASS_IN) {
    return { kind: 'refused', reason: 'class', header, name: parsed.name, type, qclass, rawQuestion, edns };
  }
  if (parsed.dotInLabel) {
    return { kind: 'refused', reason: 'dot-in-label', header, name: parsed.name, type, qclass, rawQuestion, edns };
  }

  return { kind: 'ok', header, name: parsed.name, type, qclass, rawQuestion, edns };
}

/** A UDP datagram whose source port is 0 cannot be replied to: drop it. */
export function isIgnorableUdpSource (port: number): boolean {
  return port === 0;
}
