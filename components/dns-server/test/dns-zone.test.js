/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [DNZ] The zone in the platform store: MX and CAA on runtime records (their
 * validation and their answers over UDP and TCP), the bare domain's `@` row
 * replacing `dns.records.root` type by type, NS and SOA generated from the
 * cores running a DNS server, and the zone view (sources, static entries,
 * digest equal on two cores after a refresh).
 */

const assert = require('assert');
const dns = require('dns');
const dgram = require('dgram');
const net = require('net');
const { Packet } = require('dns2');
const { createDnsServer } = require('../src/index.ts');
const { validateDnsRecord, normalizeStoredRecord, withoutServerFields } = require('../src/recordValidation.ts');

const D = 'dnz.test';

function createStore ({ rows = {}, coreInfos = [] } = {}) {
  const map = new Map(Object.entries(rows));
  return {
    map,
    coreInfos,
    async getAllDnsRecords () { return [...map].map(([subdomain, records]) => ({ subdomain, records: JSON.parse(JSON.stringify(records)) })); },
    async setDnsRecord (s, r) { map.set(s, JSON.parse(JSON.stringify(r))); },
    async deleteDnsRecord (s) { map.delete(s); },
    async getAllCoreInfos () { return coreInfos; },
    async getCoreInfo (id) { return coreInfos.find((c) => c.id === id) || null; },
    async getUserCore () { return null; }
  };
}

function createConfig (over = {}) {
  const s = { 'dns:domain': D, 'dns:defaultTTL': 60, 'dns:staticEntries': {}, 'dns:records:root': {}, 'core:id': 'core-a', ...over };
  return { get: (k) => s[k] };
}

const logger = { info () {}, warn () {}, error () {} };

let queryId = 1;
function buildQuery (name, type) {
  const q = new Packet();
  q.header.id = queryId++;
  q.header.rd = 1;
  q.questions.push({ name, type: Packet.TYPE[type], class: Packet.CLASS.IN });
  return q.toBuffer();
}

function rawQuery (port, name, type) {
  const buf = buildQuery(name, type);
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const timer = setTimeout(() => { sock.close(); reject(new Error('DNS query timeout')); }, 5000);
    sock.on('message', (msg) => { clearTimeout(timer); sock.close(); resolve(Packet.parse(msg)); });
    sock.on('error', (err) => { clearTimeout(timer); sock.close(); reject(err); });
    sock.send(buf, port, '127.0.0.1');
  });
}

function rawTcpQuery (port, name, type) {
  const buf = buildQuery(name, type);
  const len = Buffer.alloc(2);
  len.writeUInt16BE(buf.length);
  return new Promise((resolve, reject) => {
    const chunks = [];
    const sock = net.connect({ port, host: '127.0.0.1' }, () => sock.write(Buffer.concat([len, buf])));
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('DNS TCP query timeout')); }, 5000);
    sock.on('data', (chunk) => chunks.push(chunk));
    sock.on('end', () => {
      clearTimeout(timer);
      const data = Buffer.concat(chunks);
      resolve(Packet.parse(data.subarray(2, 2 + data.readUInt16BE(0))));
    });
    sock.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

async function started (store, config) {
  const server = createDnsServer({ config, platform: store, logger, platformRefreshIntervalMs: 0, responseRateLimit: { perSecond: 0, slip: 0 } });
  await server.start({ port: 0, ip: '127.0.0.1', ip6: null });
  const addrs = server._getAddresses();
  const resolver = new dns.promises.Resolver();
  resolver.setServers([`127.0.0.1:${addrs.udp.port}`]);
  return { server, udp: addrs.udp.port, tcp: addrs.tcp.port, resolver };
}

describe('[DNZV] DNS records: MX, CAA and the bare domain\'s row, validation', function () {
  it('[DNZV1] MX: priority 0 to 65535 and a host name; the null MX alone with priority 0', () => {
    for (const mx of [
      [{ priority: 10, exchange: 'mail.example.net' }],
      [{ priority: 0, exchange: 'mx1.example.net' }, { priority: 65535, exchange: 'mx2.example.net' }],
      [{ priority: 0, exchange: '.' }]
    ]) assert.deepStrictEqual(validateDnsRecord('mail', { mx }), [], JSON.stringify(mx));
    for (const mx of [
      'mail.example.net',
      [{ exchange: 'mail.example.net' }],
      [{ priority: -1, exchange: 'mail.example.net' }],
      [{ priority: 65536, exchange: 'mail.example.net' }],
      [{ priority: 1.5, exchange: 'mail.example.net' }],
      [{ priority: 10, exchange: '192.0.2.1' }],
      [{ priority: 10, exchange: 'Mail.Example.net' }],
      [{ priority: 10, exchange: 'bad host' }],
      [{ priority: 10, exchange: '.' }],
      [{ priority: 0, exchange: '.' }, { priority: 10, exchange: 'mail.example.net' }],
      [{ priority: 10, exchange: 'mail.example.net', ttl: 5 }],
      new Array(17).fill({ priority: 10, exchange: 'mail.example.net' })
    ]) assert.ok(validateDnsRecord('mail', { mx }).length > 0, JSON.stringify(mx));
  });

  it('[DNZV2] CAA: flags 0 or 128, tags issue / issuewild / iodef, values of their form', () => {
    for (const caa of [
      [{ flags: 0, tag: 'issue', value: 'letsencrypt.org' }],
      [{ tag: 'issue', value: 'letsencrypt.org; validationmethods=dns-01' }],
      [{ flags: 128, tag: 'issuewild', value: ';' }],
      [{ flags: 0, tag: 'iodef', value: 'mailto:security@example.org' }],
      [{ flags: 0, tag: 'iodef', value: 'https://report.example.org/caa' }],
      // RFC 8659 section 4.2: inner hyphens in a parameter tag, blanks around "=".
      [{ flags: 0, tag: 'issue', value: 'ca.example.net; policy-id = 1; account-uri=https://ca.example.net/acct/1' }]
    ]) assert.deepStrictEqual(validateDnsRecord('certs', { caa }), [], JSON.stringify(caa));
    for (const caa of [
      { tag: 'issue', value: 'letsencrypt.org' },
      [{ flags: 1, tag: 'issue', value: 'letsencrypt.org' }],
      [{ flags: 0, tag: 'tbs', value: 'x' }],
      [{ flags: 0, tag: 'issue', value: 'not a domain' }],
      [{ flags: 0, tag: 'issue', value: 'letsencrypt.org; bad param' }],
      [{ flags: 0, tag: 'issue', value: 'é.example' }],
      [{ flags: 0, tag: 'issue', value: 'x'.repeat(256) }],
      [{ flags: 0, tag: 'iodef', value: 'http://report.example.org' }],
      [{ flags: 0, tag: 'iodef', value: 'mailto:nobody' }],
      [{ flags: 0, tag: 'issue', value: 'ca.example.net; -lead=1' }],
      [{ flags: 0, tag: 'issue', value: 'ca.example.net; trail-=1' }],
      new Array(17).fill({ flags: 0, tag: 'issue', value: 'letsencrypt.org' })
    ]) assert.ok(validateDnsRecord('certs', { caa }).length > 0, JSON.stringify(caa));
  });

  it('[DNZV7] an empty MX or CAA list says "none" at the bare domain only; on a name it is refused', () => {
    for (const records of [{ mx: [] }, { caa: [] }, { a: ['192.0.2.1'], caa: [] }]) {
      assert.ok(validateDnsRecord('dnz-empty', records).some((p) => /at the bare domain only/.test(p)), JSON.stringify(records));
      assert.deepStrictEqual(validateDnsRecord('@', records), [], JSON.stringify(records));
    }
  });

  it('[DNZV8] a client\'s `updatedAt` on the bare domain\'s row is dropped; the server stamps it', () => {
    assert.deepStrictEqual(withoutServerFields('@', { mx: [], updatedAt: 5 }), { mx: [] });
    const sub = { a: ['192.0.2.1'] };
    assert.strictEqual(withoutServerFields('www', sub), sub);
  });

  it('[DNZV3] a name with a cname holds no mx nor caa; a stored cname with a or txt is still read', () => {
    assert.ok(validateDnsRecord('alias', { cname: 'x.example.net', mx: [{ priority: 10, exchange: 'm.example.net' }] }).length > 0);
    assert.ok(validateDnsRecord('alias', { cname: 'x.example.net', caa: [{ flags: 0, tag: 'issue', value: ';' }] }).length > 0);
    assert.deepStrictEqual(validateDnsRecord('alias', { cname: 'x.example.net', a: ['192.0.2.1'], txt: 'kept' }), []);
  });

  it('[DNZV4] mx and caa count toward the 64 values of a name', () => {
    const a = Array.from({ length: 32 }, (_, i) => '10.0.0.' + (i + 1));
    const txt = Array.from({ length: 24 }, (_, i) => 't' + i);
    const mx = Array.from({ length: 8 }, (_, i) => ({ priority: i, exchange: 'm' + i + '.example.net' }));
    assert.deepStrictEqual(validateDnsRecord('full', { a, txt, mx }), []);
    const problems = validateDnsRecord('full', { a, txt, mx, caa: [{ flags: 0, tag: 'issue', value: ';' }] });
    assert.ok(problems.some((p) => /at most 64 values/.test(p)), JSON.stringify(problems));
  });

  it('[DNZV5] the bare domain\'s row: its own keys, empty lists as values, generated SOA fields refused', () => {
    for (const records of [
      { mx: [] },
      { a: ['192.0.2.1'], txt: [], caa: [{ flags: 0, tag: 'issue', value: 'letsencrypt.org' }] },
      { ns: ['ns1.example.org', 'ns2.example.org'] },
      { soa: { admin: 'hostmaster@example.org', minimum: 300 } },
      { soa: { admin: 'hostmaster.example.org' }, updatedAt: 1700000000000 }
    ]) assert.deepStrictEqual(validateDnsRecord('@', records), [], JSON.stringify(records));
    for (const records of [
      {},
      { cname: 'x.example.net' },
      { ns: [] },
      { ns: ['192.0.2.1'] },
      { soa: { primary: 'ns1.example.org' } },
      { soa: { serial: 5 } },
      { soa: { minimum: -1 } },
      { soa: { admin: 'not an address' } },
      { updatedAt: 'now' },
      { mx: [{ priority: 10, exchange: '.' }] }
    ]) assert.ok(validateDnsRecord('@', records).length > 0, JSON.stringify(records));
    // `@` is the bare domain only: no other name may hold it.
    assert.ok(validateDnsRecord('@.x', { a: ['192.0.2.1'] }).length > 0);
  });

  it('[DNZV6] stored MX exchanges and NS names are normalised (lowercase, one trailing dot)', () => {
    const n = normalizeStoredRecord('@', { mx: [{ priority: 0, exchange: 'Mail.Example.NET.' }, { priority: 0, exchange: '.' }], ns: ['NS1.Example.org.'] });
    assert.deepStrictEqual(n.records, { mx: [{ priority: 0, exchange: 'mail.example.net' }, { priority: 0, exchange: '.' }], ns: ['ns1.example.org'] });
  });
});

describe('[DNZ] DNS zone: MX and CAA answers, the bare domain in the store, generated NS and SOA', function () {
  this.timeout(30000);
  const running = [];
  afterEach(async () => { while (running.length > 0) await running.pop().stop(); });
  async function start (store, config) {
    const s = await started(store, config);
    running.push(s.server);
    return s;
  }

  it('[DNZ1] MX and CAA of a runtime record answer over UDP and TCP', async () => {
    const store = createStore({
      rows: {
        mail: { mx: [{ priority: 5, exchange: 'mx.example.net' }, { priority: 0, exchange: 'backup.example.net' }], caa: [{ flags: 128, tag: 'issue', value: 'letsencrypt.org' }] }
      }
    });
    const { udp, tcp, resolver } = await start(store, createConfig());
    const mx = await resolver.resolveMx('mail.' + D);
    assert.deepStrictEqual(mx.map((m) => [m.priority, m.exchange]).sort(), [[0, 'backup.example.net'], [5, 'mx.example.net']]);
    const caa = await resolver.resolveCaa('mail.' + D);
    assert.deepStrictEqual(caa.map((c) => [c.critical, c.issue]), [[128, 'letsencrypt.org']]);
    for (const [type, count] of [['MX', 2], ['CAA', 1]]) {
      const viaUdp = await rawQuery(udp, 'mail.' + D, type);
      const viaTcp = await rawTcpQuery(tcp, 'mail.' + D, type);
      assert.strictEqual(viaTcp.header.rcode, 0, type);
      // dns2 decodes no CAA record: the header's answer count tells.
      assert.deepStrictEqual([viaUdp.header.ancount, viaTcp.header.ancount], [count, count], type);
    }
    assert.deepStrictEqual((await rawTcpQuery(tcp, 'mail.' + D, 'MX')).answers.map((a) => a.priority).sort(), [0, 5]);
    // NODATA for a type the name does not hold.
    const none = await rawQuery(udp, 'mail.' + D, 'TXT');
    assert.strictEqual(none.header.rcode, 0);
    assert.strictEqual(none.answers.length, 0);
    assert.strictEqual(none.authorities[0].type, Packet.TYPE.SOA, 'the generated SOA');
  });

  it('[DNZ2] priority 0 is served as 0 (files and store), and the null MX says "no mail"', async () => {
    const store = createStore({ rows: { nomail: { mx: [{ priority: 0, exchange: '.' }] } } });
    const { resolver, tcp } = await start(store, createConfig({ 'dns:records:root': { mx: [{ priority: 0, exchange: 'mail.' + D }] } }));
    const apex = await resolver.resolveMx(D);
    assert.deepStrictEqual(apex.map((m) => m.priority), [0], 'not 10');
    const nullMx = await resolver.resolveMx('nomail.' + D);
    assert.deepStrictEqual(nullMx.map((m) => [m.priority, m.exchange]), [[0, '']]);
    const viaTcp = await rawTcpQuery(tcp, D, 'MX');
    assert.strictEqual(viaTcp.answers[0].priority, 0);
  });

  it('[DNZ3] the bare domain type by type: store when the row carries the type, else files, else generated (NS, SOA)', async () => {
    const files = {
      a: ['192.0.2.1'],
      txt: ['v=spf1 -all'],
      mx: [{ priority: 10, exchange: 'files-mx.example.net' }],
      caa: [{ flags: 0, tag: 'issue', value: 'letsencrypt.org' }]
    };
    const store = createStore({ coreInfos: [{ id: 'core-a', ip: '192.0.2.10', dns: true, release: 'x' }] });
    const { server, resolver, udp } = await start(store, createConfig({ 'dns:records:root': files }));
    assert.deepStrictEqual(await resolver.resolve4(D), ['192.0.2.1']);
    assert.deepStrictEqual((await resolver.resolveMx(D)).map((m) => m.exchange), ['files-mx.example.net']);
    assert.deepStrictEqual(await resolver.resolveNs(D), ['core-a.' + D], 'generated');
    let view = server.zoneView();
    assert.deepStrictEqual(Object.fromEntries(Object.entries(view.apex).map(([t, v]) => [t, v.source])),
      { a: 'files', aaaa: null, mx: 'files', txt: 'files', caa: 'files', ns: 'generated', soa: 'generated' });

    // The store's row: MX replaced, TXT emptied ("none"), the rest from the files.
    await store.setDnsRecord('@', { mx: [{ priority: 20, exchange: 'store-mx.example.net' }], txt: [], ns: ['core-a.' + D], soa: { minimum: 120 }, updatedAt: 1_700_000_000_000 });
    await server.refreshFromPlatform();
    assert.deepStrictEqual((await resolver.resolveMx(D)).map((m) => m.exchange), ['store-mx.example.net']);
    const txt = await rawQuery(udp, D, 'TXT');
    assert.strictEqual(txt.answers.length, 0, 'an empty list in the store: none');
    assert.deepStrictEqual(await resolver.resolve4(D), ['192.0.2.1'], 'A from the files');
    const soa = (await rawQuery(udp, D, 'SOA')).answers[0];
    assert.deepStrictEqual([soa.primary, soa.serial, soa.minimum, soa.refresh], ['core-a.' + D, 1_700_000_000, 120, 3600]);
    view = server.zoneView();
    assert.deepStrictEqual(Object.fromEntries(Object.entries(view.apex).map(([t, v]) => [t, v.source])),
      { a: 'files', aaaa: null, mx: 'store', txt: 'store', caa: 'files', ns: 'store', soa: 'store' });

    // The row removed: the files at once (the next refresh).
    await store.deleteDnsRecord('@');
    await server.refreshFromPlatform();
    assert.deepStrictEqual((await resolver.resolveMx(D)).map((m) => m.exchange), ['files-mx.example.net']);
    assert.deepStrictEqual(await resolver.resolveTxt(D), [['v=spf1 -all']]);
  });

  it('[DNZ4] generated NS: every core running a DNS server with an address, in core-id order; SOA on the first, admin from letsEncrypt.email', async () => {
    const store = createStore({
      coreInfos: [
        { id: 'core-c', ip: '192.0.2.3', dns: true, release: 'x' },
        { id: 'core-a', ip: '192.0.2.1', dns: true, release: 'x' },
        { id: 'core-b', ip: '192.0.2.2', release: 'x' }, // no DNS server
        { id: 'core-d', dns: true, release: 'x' } // no address
      ]
    });
    const { resolver, udp, server } = await start(store, createConfig({ 'core:id': 'core-c', 'letsEncrypt:email': 'ops@example.org' }));
    assert.deepStrictEqual(await resolver.resolveNs(D), ['core-a.' + D, 'core-c.' + D]);
    const soa = (await rawQuery(udp, D, 'SOA')).answers[0];
    assert.deepStrictEqual([soa.primary, soa.admin, soa.serial, soa.retry, soa.expiration, soa.minimum], ['core-a.' + D, 'ops.example.org', 1, 600, 604800, 60]);
    // The generated NS names resolve to the cores.
    assert.deepStrictEqual(await resolver.resolve4('core-a.' + D), ['192.0.2.1']);
    // A core joins: it enters the NS set at the next refresh, without an edit.
    store.coreInfos.push({ id: 'core-0', ip: '192.0.2.9', dns: true, release: 'x' });
    await server.refreshFromPlatform();
    assert.deepStrictEqual((await resolver.resolveNs(D))[0], 'core-0.' + D);
    // Without letsEncrypt.email: hostmaster@<domain>.
    const other = await start(createStore(), createConfig());
    const soa2 = (await rawQuery(other.udp, D, 'SOA')).answers[0];
    assert.deepStrictEqual([soa2.primary, soa2.admin], ['core-a.' + D, 'hostmaster.' + D]);
  });

  it('[DNZ5] two cores reading the same store serve the same digest after a refresh', async () => {
    const store = createStore({ rows: { www: { a: ['192.0.2.5'] } } });
    const a = createDnsServer({ config: createConfig({ 'core:id': 'core-a' }), platform: store, logger, platformRefreshIntervalMs: 0 });
    const b = createDnsServer({ config: createConfig({ 'core:id': 'core-b', 'dns:records:root': { a: ['192.0.2.7'] } }), platform: store, logger, platformRefreshIntervalMs: 0 });
    await a.refreshFromPlatform();
    await b.refreshFromPlatform();
    assert.strictEqual(a.zoneView().digest, b.zoneView().digest, 'the files of a core are not in the digest');
    await store.setDnsRecord('@', { mx: [{ priority: 10, exchange: 'mail.example.net' }] });
    await a.refreshFromPlatform();
    assert.notStrictEqual(a.zoneView().digest, b.zoneView().digest, 'core-b still serves the previous rows');
    await b.refreshFromPlatform();
    assert.strictEqual(a.zoneView().digest, b.zoneView().digest);
    assert.ok(b.zoneView().loadedAt > 0);
  });

  it('[DNZ6] zone view: static entries against the store, the names the platform answers, the cores not ready', async () => {
    const store = createStore({
      rows: { same: { a: ['192.0.2.1'] }, diff: { a: ['192.0.2.99'] } },
      coreInfos: [{ id: 'core-a', ip: '192.0.2.10', dns: true, release: 'x', sites: ['portal'] }, { id: 'core-old', ip: '192.0.2.11' }]
    });
    const config = createConfig({
      'dns:staticEntries': { same: { a: ['192.0.2.1'] }, diff: { a: ['192.0.2.2'] }, alone: { txt: ['x'] } },
      'oauth:issuer': 'https://auth.' + D
    });
    const server = createDnsServer({ config, platform: store, logger, platformRefreshIntervalMs: 0 });
    await server.refreshFromPlatform();
    const view = server.zoneView();
    assert.strictEqual(view.domain, D);
    assert.deepStrictEqual(view.staticEntries.map((e) => [e.subdomain, e.inStore]), [['alone', 'absent'], ['diff', 'different'], ['same', 'same']]);
    assert.deepStrictEqual(view.coresNotReady, ['core-old']);
    const kinds = Object.fromEntries(view.generated.map((g) => [g.name, g.kind]));
    assert.deepStrictEqual([kinds['core-a'], kinds['core-old'], kinds.reg, kinds.lsc, kinds.portal, kinds.auth], ['core', 'core', 'service', 'service', 'site', 'issuer']);
    // The file entry wins on this core: the store's value is not served here.
    const s = await start(store, config);
    assert.deepStrictEqual(await s.resolver.resolve4('diff.' + D), ['192.0.2.2']);
  });

  it('[DNZ8] a file MX in zone-file form (trailing dot, capitals) is served, normalised', async () => {
    const warnings = [];
    const config = createConfig({ 'dns:records:root': { mx: [{ priority: 10, exchange: 'Mail.DNZ8-Example.org.' }, { exchange: 'backup.dnz8-example.org.' }, { priority: 5, exchange: '192.0.2.1' }] } });
    const server = createDnsServer({ config, platform: createStore(), logger: { ...logger, warn: (m) => warnings.push(m) }, platformRefreshIntervalMs: 0, responseRateLimit: { perSecond: 0, slip: 0 } });
    await server.start({ port: 0, ip: '127.0.0.1', ip6: null });
    running.push(server);
    const resolver = new dns.promises.Resolver();
    resolver.setServers([`127.0.0.1:${server._getAddresses().udp.port}`]);
    assert.deepStrictEqual((await resolver.resolveMx(D)).map((m) => [m.priority, m.exchange]).sort(),
      [[10, 'backup.dnz8-example.org'], [10, 'mail.dnz8-example.org']]);
    assert.deepStrictEqual(server.zoneView().apex.mx.source, 'files');
    // An address is not a host name: left out, with a warning.
    assert.ok(warnings.some((w) => /192\.0\.2\.1/.test(w) && /not served/.test(w)), JSON.stringify(warnings));
  });

  it('[DNZ9] a file CAA that earlier releases served is still served (any tag, any flags octet); one the encoder cannot carry is not', async () => {
    const warnings = [];
    const caa = [
      { flags: 0, tag: 'issue', value: 'letsencrypt.org' },
      { flags: 0, tag: 'issuemail', value: 'mail-ca.dnz9.example' },
      { tag: 'contactemail', value: 'security@dnz9.example' },
      { flags: 1, tag: 'issue', value: 'ca.dnz9.example' },
      { flags: 0, tag: 'bad tag', value: 'x' },
      { flags: 300, tag: 'issue', value: 'ca.dnz9.example' }
    ];
    const server = createDnsServer({ config: createConfig({ 'dns:records:root': { caa } }), platform: createStore(), logger: { ...logger, warn: (m) => warnings.push(m) }, platformRefreshIntervalMs: 0, responseRateLimit: { perSecond: 0, slip: 0 } });
    await server.start({ port: 0, ip: '127.0.0.1', ip6: null });
    running.push(server);
    const addrs = server._getAddresses();
    const resolver = new dns.promises.Resolver();
    resolver.setServers([`127.0.0.1:${addrs.udp.port}`]);
    const served = await resolver.resolveCaa(D);
    assert.strictEqual(served.length, 4, JSON.stringify(served));
    assert.ok(served.some((c) => c.issuemail === 'mail-ca.dnz9.example'), JSON.stringify(served));
    assert.ok(served.some((c) => c.contactemail === 'security@dnz9.example'), JSON.stringify(served));
    assert.ok(served.some((c) => c.critical === 1 && c.issue === 'ca.dnz9.example'), JSON.stringify(served));
    assert.strictEqual((await rawTcpQuery(addrs.tcp.port, D, 'CAA')).header.ancount, 4);
    assert.ok(warnings.some((w) => /"bad tag"/.test(w) && /is not served/.test(w)), JSON.stringify(warnings));
    assert.ok(warnings.some((w) => /issuemail/.test(w) && /store refuses it/.test(w)), JSON.stringify(warnings));
  });

  it('[DNZ10] CAA at the bare domain (flags 0 and 128) and the null MX answer over UDP and TCP', async () => {
    const store = createStore({
      rows: {
        '@': { caa: [{ flags: 0, tag: 'issue', value: 'letsencrypt.org' }, { flags: 128, tag: 'iodef', value: 'mailto:security@dnz10.example' }], mx: [{ priority: 0, exchange: '.' }] }
      },
      coreInfos: [{ id: 'core-a', ip: '192.0.2.10', dns: true, release: 'x' }]
    });
    const { resolver, udp, tcp } = await start(store, createConfig());
    const caa = await resolver.resolveCaa(D);
    assert.deepStrictEqual(caa.map((c) => [c.critical, c.issue ?? c.iodef]).sort(), [[0, 'letsencrypt.org'], [128, 'mailto:security@dnz10.example']]);
    assert.strictEqual((await rawQuery(udp, D, 'CAA')).header.ancount, 2);
    const viaTcp = await rawTcpQuery(tcp, D, 'CAA');
    assert.deepStrictEqual([viaTcp.header.rcode, viaTcp.header.ancount], [0, 2]);
    const nullMx = await rawTcpQuery(tcp, D, 'MX');
    assert.deepStrictEqual(nullMx.answers.map((a) => [a.priority, a.exchange]), [[0, '']]);
  });

  it('[DNZ11] generated NS leave out a core marked unavailable', async () => {
    const store = createStore({
      coreInfos: [
        { id: 'core-a', ip: '192.0.2.1', dns: true, release: 'x' },
        { id: 'core-b', ip: '192.0.2.2', dns: true, release: 'x', available: false },
        { id: 'core-c', ip: '192.0.2.3', dns: true, release: 'x', available: true }
      ]
    });
    const { resolver } = await start(store, createConfig());
    assert.deepStrictEqual(await resolver.resolveNs(D), ['core-a.' + D, 'core-c.' + D]);
  });

  it('[DNZ12] a store SOA override is served over a file SOA: primary and serial stay generated', async () => {
    const fileSoa = { primary: 'ns.files.example', admin: 'files.example', serial: 42, refresh: 1, retry: 2, expiration: 3, minimum: 4 };
    const store = createStore({ coreInfos: [{ id: 'core-a', ip: '192.0.2.10', dns: true, release: 'x' }] });
    const { server, udp } = await start(store, createConfig({ 'dns:records:root': { soa: fileSoa } }));
    let soa = (await rawQuery(udp, D, 'SOA')).answers[0];
    assert.deepStrictEqual([soa.primary, soa.serial, soa.minimum], ['ns.files.example', 42, 4], 'the files');
    await store.setDnsRecord('@', { soa: { minimum: 99 }, updatedAt: 1_700_000_000_000 });
    await server.refreshFromPlatform();
    soa = (await rawQuery(udp, D, 'SOA')).answers[0];
    assert.deepStrictEqual([soa.primary, soa.admin, soa.serial, soa.refresh, soa.minimum], ['core-a.' + D, 'hostmaster.' + D, 1_700_000_000, 3600, 99]);
    assert.strictEqual(server.zoneView().apex.soa.source, 'store');
    // Written through the server itself: stamped (the serial moves) and normalised as at a refresh.
    const before = Date.now();
    await server.updateStaticEntry('@', { soa: { minimum: 99 }, mx: [{ priority: 10, exchange: 'mail.example.net' }], updatedAt: 1 });
    assert.ok(store.map.get('@').updatedAt >= before, 'the time of the write');
    assert.ok((await rawQuery(udp, D, 'SOA')).answers[0].serial >= Math.floor(before / 1000));
  });

  it('[DNZ13] a store row under a core id or the issuer label is served ahead of what the platform answers there', async () => {
    const store = createStore({ coreInfos: [{ id: 'core-a', ip: '192.0.2.10', dns: true, release: 'x' }, { id: 'core-b', ip: '192.0.2.11', dns: true, release: 'x' }] });
    const config = createConfig({ 'oauth:issuer': 'https://auth.' + D, 'dns:staticEntries': { auth: { a: ['192.0.2.12'] } } });
    const { server, resolver } = await start(store, config);
    await server.refreshFromPlatform();
    assert.deepStrictEqual(await resolver.resolve4('core-b.' + D), ['192.0.2.11'], 'the core-info row');
    await store.setDnsRecord('core-b', { a: ['203.0.113.9'] });
    await server.refreshFromPlatform();
    assert.deepStrictEqual(await resolver.resolve4('core-b.' + D), ['203.0.113.9'], 'the store row wins over the core-info row');
    // The issuer label from the files' static entry: the file wins on this core ...
    await store.setDnsRecord('auth', { a: ['203.0.113.10'] });
    await server.refreshFromPlatform();
    assert.deepStrictEqual(await resolver.resolve4('auth.' + D), ['192.0.2.12']);
    // ... and a core without that entry serves the store row.
    const other = await start(store, createConfig({ 'core:id': 'core-b', 'oauth:issuer': 'https://auth.' + D }));
    await other.server.refreshFromPlatform();
    assert.deepStrictEqual(await other.resolver.resolve4('auth.' + D), ['203.0.113.10']);
  });

  it('[DNZ7] a bare domain row of the wrong shape is not served: the files stay', async () => {
    const warnings = [];
    const store = createStore({ rows: { '@': { cname: 'elsewhere.example.net' } } });
    const server = createDnsServer({ config: createConfig({ 'dns:records:root': { a: ['192.0.2.1'] } }), platform: store, logger: { ...logger, warn: (m) => warnings.push(m) }, platformRefreshIntervalMs: 0 });
    await server.refreshFromPlatform();
    assert.deepStrictEqual(server.zoneView().apex.a, { value: ['192.0.2.1'], source: 'files' });
    assert.ok(warnings.some((w) => /"@" is not served/.test(w)), JSON.stringify(warnings));
  });
});
