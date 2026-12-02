/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('assert');
const dgram = require('dgram');
const net = require('net');
const dns2 = require('dns2');
const { Packet } = dns2;
const { createDnsServer } = require('../src/index.ts');

/**
 * [DNED] EDNS(0) in the embedded DNS (RFC 6891): a query's OPT is answered
 * with an OPT, UDP answers grow to the requestor's payload size (at most 1232),
 * BADVERS for an unknown version, FORMERR without OPT for a malformed one.
 */

const DOMAIN = 'edns.test';
const MID_TXT = 'm'.repeat(700); // an answer between 512 and 1232 octets
const BIG_TXT = 'b'.repeat(1400); // an answer above 1232 octets

let queryId = 1;

// An OPT record (RFC 6891 section 6.1.2).
function optRecord ({ owner = Buffer.from([0]), size = 1232, version = 0, doBit = false, z = 0, rdlen } = {}) {
  const fixed = Buffer.alloc(10);
  fixed.writeUInt16BE(41, 0);
  fixed.writeUInt16BE(size, 2);
  fixed.writeUInt32BE(((version << 16) | (doBit ? 0x8000 : 0) | z) >>> 0, 4);
  fixed.writeUInt16BE(rdlen ?? 0, 8);
  return Buffer.concat([owner, fixed]);
}

// A query (dns2-encoded question) with the given raw additional records and opcode.
function query (name, type = 'A', { additionals = [], opcode = 0, qclass = Packet.CLASS.IN } = {}) {
  const q = new Packet();
  q.header.id = queryId++;
  q.header.rd = 1;
  q.header.opcode = opcode;
  q.questions.push({ name, type: Packet.TYPE[type], class: qclass });
  const base = q.toBuffer();
  base.writeUInt16BE(additionals.length, 10);
  return Buffer.concat([base, ...additionals]);
}

// Read the reply header, and its OPT when there is one (always the last 11
// octets: this server adds a single option-less OPT at the end).
function parseReply (buf) {
  const flags = buf.readUInt16BE(2);
  const reply = {
    rcode: flags & 0xf,
    tc: (flags >> 9) & 1,
    qdcount: buf.readUInt16BE(4),
    ancount: buf.readUInt16BE(6),
    nscount: buf.readUInt16BE(8),
    arcount: buf.readUInt16BE(10),
    length: buf.length,
    opt: null
  };
  if (reply.arcount === 1) {
    const o = buf.subarray(buf.length - 11);
    assert.strictEqual(o[0], 0, 'OPT owner is the root');
    assert.strictEqual(o.readUInt16BE(1), 41, 'TYPE OPT');
    const ttl = o.readUInt32BE(5);
    reply.opt = {
      size: o.readUInt16BE(3),
      extRcode: ttl >>> 24,
      version: (ttl >>> 16) & 0xff,
      do: (ttl & 0x8000) !== 0,
      z: ttl & 0x7fff,
      rdlen: o.readUInt16BE(9)
    };
  }
  return reply;
}

function udpSend (port, buf, { timeout = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const timer = setTimeout(() => { sock.close(); reject(new Error('no UDP reply')); }, timeout);
    sock.on('message', (msg) => { clearTimeout(timer); sock.close(); resolve(parseReply(msg)); });
    sock.on('error', (err) => { clearTimeout(timer); sock.close(); reject(err); });
    sock.send(buf, port, '127.0.0.1');
  });
}

function tcpSend (port, buf, { timeout = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(buf.length);
    const chunks = [];
    const sock = net.connect({ port, host: '127.0.0.1' }, () => sock.write(Buffer.concat([len, buf])));
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('no TCP reply')); }, timeout);
    sock.on('data', (c) => chunks.push(c));
    sock.on('close', () => {
      clearTimeout(timer);
      const data = Buffer.concat(chunks);
      if (data.length < 2) return reject(new Error('empty TCP reply'));
      resolve(parseReply(data.subarray(2, 2 + data.readUInt16BE(0))));
    });
    sock.on('error', () => {});
  });
}

async function startServer ({ responseRateLimit } = {}) {
  const store = {
    'dns:domain': DOMAIN,
    'dns:defaultTTL': 60,
    'dns:staticEntries': {
      www: { a: ['192.0.2.10'] },
      mid: { txt: [MID_TXT] },
      big: { txt: [BIG_TXT] }
    },
    'dns:records:root': {
      a: ['192.0.2.1'],
      soa: { primary: 'ns1.edns.test', admin: 'admin.edns.test', serial: 1, refresh: 3600, retry: 600, expiration: 604800, minimum: 300 }
    }
  };
  const platform = {
    async getUserCore () { return null; },
    async getCoreInfo () { return null; },
    async getAllCoreInfos () { return []; }
  };
  const logger = { info () {}, warn () {}, error () {}, debug () {} };
  const server = createDnsServer({
    config: { get: (k) => store[k] },
    platform,
    logger,
    platformRefreshIntervalMs: 0,
    responseRateLimit: responseRateLimit ?? { perSecond: 0, slip: 2 }
  });
  await server.start({ port: 0, ip: '127.0.0.1' });
  const addresses = server._getAddresses();
  return { server, udp: addresses.udp.port, tcp: addresses.tcp.port };
}

describe('[DNED] DNS EDNS(0) (RFC 6891)', function () {
  this.timeout(10000);
  let s;

  before(async () => { s = await startServer(); });
  after(async () => { await s.server.stop(); });

  function assertServerOpt (reply, what) {
    assert.ok(reply.opt != null, what + ': the reply carries an OPT');
    assert.strictEqual(reply.arcount, 1, what);
    assert.strictEqual(reply.opt.size, 1232, what + ': advertised UDP payload size');
    assert.strictEqual(reply.opt.version, 0, what + ': EDNS version');
    assert.strictEqual(reply.opt.rdlen, 0, what + ': no options');
  }

  it('[DNE01] a query with an OPT is answered with an OPT over UDP', async () => {
    const r = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord()] }));
    assert.strictEqual(r.rcode, 0);
    assert.strictEqual(r.ancount, 1);
    assertServerOpt(r, 'udp');
    assert.strictEqual(r.opt.extRcode, 0);
  });

  it('[DNE02] a query with an OPT is answered with an OPT over TCP', async () => {
    const r = await tcpSend(s.tcp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord()] }));
    assert.strictEqual(r.rcode, 0);
    assert.strictEqual(r.ancount, 1);
    assertServerOpt(r, 'tcp');
  });

  it('[DNE03] a query without an OPT gets no OPT (UDP and TCP)', async () => {
    const viaUdp = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A'));
    const viaTcp = await tcpSend(s.tcp, query(`www.${DOMAIN}`, 'A'));
    for (const r of [viaUdp, viaTcp]) {
      assert.strictEqual(r.ancount, 1);
      assert.strictEqual(r.arcount, 0);
      assert.strictEqual(r.opt, null);
    }
  });

  it('[DNE04] an EDNS version above 0 is BADVERS: header RCODE 0, OPT extended RCODE 1, no answers, question echoed', async () => {
    const r = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord({ version: 1 })] }));
    assert.strictEqual(r.rcode, 0);
    assert.strictEqual(r.ancount, 0);
    assert.strictEqual(r.qdcount, 1);
    assertServerOpt(r, 'badvers');
    assert.strictEqual(r.opt.extRcode, 1, 'BADVERS = 16 = extended RCODE 1, header 0');
  });

  it('[DNE05] a malformed OPT is FORMERR, and (this server\'s choice) without an OPT', async () => {
    const owner = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord({ owner: Buffer.from([1, 0x61, 0]) })] }));
    const overrun = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord({ rdlen: 9 })] }));
    const twoOpts = await tcpSend(s.tcp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord(), optRecord()] }));
    for (const r of [owner, overrun, twoOpts]) {
      assert.strictEqual(r.rcode, 1, 'FORMERR');
      assert.strictEqual(r.arcount, 0);
      assert.strictEqual(r.opt, null);
    }
  });

  it('[DNE06] two additional records stay FORMERR; with one valid OPT among them the reply carries an OPT', async () => {
    const a = Buffer.concat([Buffer.from([0]), Buffer.from([0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 1])]);
    const noOpt = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [a, a] }));
    assert.strictEqual(noOpt.rcode, 1);
    assert.strictEqual(noOpt.opt, null);
    const withOpt = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord(), a] }));
    assert.strictEqual(withOpt.rcode, 1);
    assert.strictEqual(withOpt.qdcount, 0, 'header-only');
    assertServerOpt(withOpt, 'formerr');
  });

  it('[DNE07] UDP size: an answer between 512 and 1232 octets is truncated without an OPT, whole with one', async () => {
    const plain = await udpSend(s.udp, query(`mid.${DOMAIN}`, 'TXT'));
    assert.strictEqual(plain.tc, 1, 'no OPT: 512 limit');
    assert.strictEqual(plain.ancount, 0);
    assert.ok(plain.length <= 512);

    const edns = await udpSend(s.udp, query(`mid.${DOMAIN}`, 'TXT', { additionals: [optRecord({ size: 1232 })] }));
    assert.strictEqual(edns.tc, 0, 'OPT 1232: whole');
    assert.strictEqual(edns.ancount, 1);
    assert.ok(edns.length > 512 && edns.length <= 1232, String(edns.length));
    assertServerOpt(edns, 'whole');

    const small = await udpSend(s.udp, query(`mid.${DOMAIN}`, 'TXT', { additionals: [optRecord({ size: 300 })] }));
    assert.strictEqual(small.tc, 1, 'requestor size 300: 512 limit');
    assertServerOpt(small, 'truncated');

    const tiny = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord({ size: 20 })] }));
    assert.strictEqual(tiny.tc, 0, 'a requestor size below 512 counts as 512 (RFC 6891 section 6.2.5)');
    assert.strictEqual(tiny.ancount, 1);

    const large = await udpSend(s.udp, query(`mid.${DOMAIN}`, 'TXT', { additionals: [optRecord({ size: 4096 })] }));
    assert.strictEqual(large.tc, 0);
    assert.strictEqual(large.ancount, 1);
  });

  it('[DNE08] UDP size: an answer above 1232 octets is truncated even when the requestor offers more; TCP returns it whole', async () => {
    const udp = await udpSend(s.udp, query(`big.${DOMAIN}`, 'TXT', { additionals: [optRecord({ size: 4096 })] }));
    assert.strictEqual(udp.tc, 1);
    assert.strictEqual(udp.ancount, 0);
    assertServerOpt(udp, 'truncated');
    const tcp = await tcpSend(s.tcp, query(`big.${DOMAIN}`, 'TXT', { additionals: [optRecord({ size: 4096 })] }));
    assert.strictEqual(tcp.tc, 0);
    assert.strictEqual(tcp.ancount, 1);
    assertServerOpt(tcp, 'tcp');
  });

  it('[DNE09] the DO bit is copied (RFC 3225 section 3), the other Z bits are not, and no DNSSEC record is served', async () => {
    const withDo = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord({ doBit: true, z: 0x1234 })] }));
    assert.strictEqual(withDo.opt.do, true);
    assert.strictEqual(withDo.opt.z, 0);
    assert.strictEqual(withDo.ancount, 1, 'the A record only, no RRSIG');
    const withoutDo = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord({ z: 0x1234 })] }));
    assert.strictEqual(withoutDo.opt.do, false);
    assert.strictEqual(withoutDo.opt.z, 0);
  });

  it('[DNE10] REFUSED, NXDOMAIN and NOTIMP replies carry an OPT', async () => {
    const outOfZone = await udpSend(s.udp, query('www.example.org', 'A', { additionals: [optRecord()] }));
    assert.strictEqual(outOfZone.rcode, 5);
    assertServerOpt(outOfZone, 'refused (out of zone)');
    const chaos = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord()], qclass: 3 }));
    assert.strictEqual(chaos.rcode, 5);
    assertServerOpt(chaos, 'refused (class)');
    const nx = await tcpSend(s.tcp, query(`nobody.${DOMAIN}`, 'A', { additionals: [optRecord()] }));
    assert.strictEqual(nx.rcode, 3);
    assert.strictEqual(nx.nscount, 1, 'SOA in authority');
    assertServerOpt(nx, 'nxdomain');
    const notimp = await udpSend(s.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord()], opcode: 4 }));
    assert.strictEqual(notimp.rcode, 4);
    assertServerOpt(notimp, 'notimp');
  });

  it('[DNE11] a rate-limited query with an OPT is sent truncated with an OPT', async () => {
    const limited = await startServer({ responseRateLimit: { perSecond: 1, slip: 1 } });
    try {
      const replies = [];
      for (let i = 0; i < 3; i++) {
        replies.push(await udpSend(limited.udp, query(`user${i}.${DOMAIN}`, 'A', { additionals: [optRecord()] })));
      }
      const truncated = replies.filter((r) => r.tc === 1);
      assert.ok(truncated.length >= 1, 'some answers are rate-limited');
      for (const r of truncated) {
        assert.strictEqual(r.ancount, 0);
        assertServerOpt(r, 'slip');
      }
    } finally {
      await limited.server.stop();
    }
  });

  it('[DNE12] a UDP answer above 512 octets (a static TXT) is metered by the response rate limit; small answers, answers without an OPT and TCP are not', async () => {
    const limited = await startServer({ responseRateLimit: { perSecond: 2, slip: 1 } });
    try {
      const mid = () => query(`mid.${DOMAIN}`, 'TXT', { additionals: [optRecord()] });
      // Without an OPT the answer is truncated to fit 512 octets, as before, and not metered.
      for (let i = 0; i < 3; i++) {
        const plain = await udpSend(limited.udp, query(`mid.${DOMAIN}`, 'TXT'));
        assert.strictEqual(plain.tc, 1);
        assert.strictEqual(plain.ancount, 0);
        assert.strictEqual(plain.opt, null);
      }
      // Under the budget the large answer is whole: the replies above did not use it.
      const first = await udpSend(limited.udp, mid());
      assert.strictEqual(first.tc, 0, 'under the budget: whole');
      assert.strictEqual(first.ancount, 1);
      assert.ok(first.length > 512, String(first.length));
      // Past the budget: sent truncated (slip 1), no records, with an OPT.
      const replies = [];
      for (let i = 0; i < 5; i++) replies.push(await udpSend(limited.udp, mid()));
      const truncated = replies.filter((r) => r.tc === 1);
      assert.ok(truncated.length >= 1, 'past the budget the answer is metered');
      for (const r of replies) {
        if (r.tc === 1) {
          assert.strictEqual(r.ancount, 0);
          assertServerOpt(r, 'slip');
        } else {
          assert.strictEqual(r.ancount, 1);
        }
      }
      // A small answer stays unmetered, and TCP is not limited.
      for (let i = 0; i < 4; i++) {
        const small = await udpSend(limited.udp, query(`www.${DOMAIN}`, 'A', { additionals: [optRecord()] }));
        assert.strictEqual(small.tc, 0);
        assert.strictEqual(small.ancount, 1);
      }
      const viaTcp = await tcpSend(limited.tcp, mid());
      assert.strictEqual(viaTcp.tc, 0);
      assert.strictEqual(viaTcp.ancount, 1);
    } finally {
      await limited.server.stop();
    }
  });
});
