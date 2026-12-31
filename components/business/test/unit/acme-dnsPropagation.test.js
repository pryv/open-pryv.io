/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [DNSP] DNS-01: the wait for the challenge record on every authoritative
 * nameserver of the zone before the CA is told to validate
 * (`dnsPropagation.ts`), and its use by `PlatformDBDnsWriter.create`.
 */

const assert = require('node:assert/strict');
const dns2 = require('dns2');
const { waitForTxtPropagation, propagationWaiter, propagationWaiterFor, systemLookup } = require('../../src/acme/dnsPropagation.ts');
const { PlatformDBDnsWriter } = require('../../src/acme/CertRenewer.ts');

const ZONE = 'ex.com';
const FQDN = '_acme-challenge.ex.com';
const VALUE = 'key-authorization-digest';

/** A clock that only moves when the wait sleeps. */
function fakeClock () {
  let t = 1_000_000;
  const sleeps = [];
  return {
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    sleeps
  };
}

/**
 * A lookup over a table: `ns` the NS set (or an Error), `addresses` by host,
 * `txt` by address: a function of the round (1 for the first query of that
 * address) answering the TXT values, or throwing.
 */
function tableLookup ({ ns, addresses, txt }) {
  const rounds = new Map();
  const queries = [];
  return {
    queries,
    nameservers: async (zone) => {
      assert.equal(zone, ZONE);
      if (ns instanceof Error) throw ns;
      return ns;
    },
    addresses: async (host) => {
      const found = addresses[host];
      if (found instanceof Error) throw found;
      return found ?? [];
    },
    txtAt: async (address, fqdn) => {
      queries.push([address, fqdn]);
      const round = (rounds.get(address) ?? 0) + 1;
      rounds.set(address, round);
      return txt[address](round);
    }
  };
}

describe('[DNSP] DNS-01 propagation wait on every nameserver', () => {
  it('[DNSP1] waits until the lagging nameserver answers the value too, then confirms', async () => {
    const clock = fakeClock();
    const lines = [];
    const lookup = tableLookup({
      ns: ['ns-a.ex.com.', 'NS-B.ex.com'],
      addresses: { 'ns-a.ex.com': ['192.0.2.1'], 'ns-b.ex.com': ['192.0.2.2'] },
      txt: {
        '192.0.2.1': () => [VALUE],
        // The second nameserver has not refreshed yet: an older value, then nothing, then the value.
        '192.0.2.2': (round) => round === 1 ? ['an-older-value'] : round === 2 ? [] : ['an-older-value', VALUE]
      }
    });
    const result = await waitForTxtPropagation({ zone: ZONE, fqdn: FQDN, value: VALUE, lookup, intervalMs: 5000, timeoutMs: 60_000, log: (l) => lines.push(l), now: clock.now, sleep: clock.sleep });
    assert.equal(result.confirmed, true);
    assert.deepEqual(result.nameservers.map((s) => [s.nameserver, s.seen]), [['ns-a.ex.com', true], ['ns-b.ex.com', true]]);
    assert.deepEqual(clock.sleeps, [5000, 5000], 'two more rounds for the lagging nameserver');
    assert.equal(lookup.queries.filter(([a]) => a === '192.0.2.1').length, 1, 'a nameserver that answered is not asked again');
    assert.ok(lookup.queries.every(([, name]) => name === FQDN));
    assert.match(lines.at(-1), /answers the challenge on every nameserver of ex\.com \(after 10s\)/);
  });

  it('[DNSP2] gives up after the total timeout, names the nameserver that never answered it, and does not throw', async () => {
    const clock = fakeClock();
    const lines = [];
    const lookup = tableLookup({
      ns: ['ns-a.ex.com', 'ns-b.ex.com'],
      addresses: { 'ns-a.ex.com': ['192.0.2.1'], 'ns-b.ex.com': ['192.0.2.2'] },
      txt: {
        '192.0.2.1': () => [VALUE],
        '192.0.2.2': () => { throw Object.assign(new Error('queryTxt ETIMEOUT'), { code: 'ETIMEOUT' }); }
      }
    });
    const result = await waitForTxtPropagation({ zone: ZONE, fqdn: FQDN, value: VALUE, lookup, intervalMs: 5000, timeoutMs: 12_000, log: (l) => lines.push(l), now: clock.now, sleep: clock.sleep });
    assert.equal(result.confirmed, false);
    assert.equal(result.reason, 'timeout');
    assert.deepEqual(clock.sleeps, [5000, 5000, 2000], 'bounded: the last sleep stops at the deadline');
    assert.equal(result.elapsedMs, 12_000);
    assert.match(lines.at(-1), /still does not answer the challenge after 12s on ns-b\.ex\.com \(192\.0\.2\.2\): the CA is told to validate anyway/);
    assert.ok(!lines.at(-1).includes('ns-a'), 'only the nameserver that did not answer it');
  });

  it('[DNSP3] a nameserver counts once one of its addresses answers the value; its addresses are read again while none is found', async () => {
    const clock = fakeClock();
    let addressReads = 0;
    const lookup = tableLookup({
      ns: ['ns-a.ex.com'],
      addresses: {},
      txt: {
        '2001:db8::1': () => { throw new Error('ENETUNREACH'); },
        '192.0.2.1': () => [VALUE]
      }
    });
    lookup.addresses = async () => (++addressReads === 1 ? [] : ['2001:db8::1', '192.0.2.1']);
    const result = await waitForTxtPropagation({ zone: ZONE, fqdn: FQDN, value: VALUE, lookup, intervalMs: 1000, timeoutMs: 10_000, now: clock.now, sleep: clock.sleep });
    assert.equal(result.confirmed, true);
    assert.equal(addressReads, 2);
    assert.deepEqual(result.nameservers[0].addresses, ['2001:db8::1', '192.0.2.1']);
  });

  it('[DNSP4] the NS set cannot be read: no-nameservers at once; the waiter then waits the fixed fallback', async () => {
    const clock = fakeClock();
    const lines = [];
    const lookup = tableLookup({ ns: new Error('queryNs ENOTFOUND ex.com'), addresses: {}, txt: {} });
    const direct = await waitForTxtPropagation({ zone: ZONE, fqdn: FQDN, value: VALUE, lookup, log: (l) => lines.push(l), now: clock.now, sleep: clock.sleep });
    assert.equal(direct.confirmed, false);
    assert.equal(direct.reason, 'no-nameservers');
    assert.deepEqual(clock.sleeps, []);
    assert.match(lines[0], /nameservers of ex\.com could not be read \(queryNs ENOTFOUND ex\.com\)/);

    const empty = tableLookup({ ns: [], addresses: {}, txt: {} });
    const wait = propagationWaiter({ zone: ZONE, lookup: empty, fallbackWaitMs: 30_000, now: clock.now, sleep: clock.sleep });
    const viaWaiter = await wait('_acme-challenge', VALUE);
    assert.equal(viaWaiter.reason, 'no-nameservers');
    assert.deepEqual(clock.sleeps, [30_000], 'the fixed wait of earlier releases');
  });

  it('[DNSP5] the waiter queries the name in the zone (relative or already qualified), and PlatformDBDnsWriter waits on it instead of the fixed delay', async () => {
    const clock = fakeClock();
    const lookup = tableLookup({ ns: ['ns-a.ex.com'], addresses: { 'ns-a.ex.com': ['192.0.2.1'] }, txt: { '192.0.2.1': () => [VALUE] } });
    const wait = propagationWaiter({ zone: 'EX.com.', lookup, now: clock.now, sleep: clock.sleep });
    await wait('_acme-challenge', VALUE);
    await wait('_acme-challenge.ex.com.', VALUE);
    assert.deepEqual(lookup.queries.map(([, n]) => n), [FQDN, FQDN]);

    const dns = new Map();
    const db = {
      getDnsRecord: async (name) => dns.get(name) ?? null,
      setDnsRecord: async (name, rec) => { dns.set(name, rec); },
      deleteDnsRecord: async (name) => { dns.delete(name); }
    };
    const waited = [];
    // A fixed wait of 10 s would time the test out: the propagation wait replaces it.
    const writer = new PlatformDBDnsWriter({ platformDB: db, waitMs: 10_000, waitForPropagation: async (name, value) => { waited.push([name, value, dns.get(name)?.txt]); } });
    const t0 = Date.now();
    await writer.create('_acme-challenge', VALUE);
    assert.ok(Date.now() - t0 < 2000, 'no fixed wait');
    assert.deepEqual(waited, [['_acme-challenge', VALUE, [VALUE]]], 'the wait starts once the record is written');
  });

  it('[DNSP8] the challenges of one order, created at the same time, both stay in the record (and both waits run)', async () => {
    const dns = new Map();
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    // A store that answers later, as the platform store does over HTTP.
    const db = {
      getDnsRecord: async (name) => { await tick(); return dns.get(name) ?? null; },
      setDnsRecord: async (name, rec) => { await tick(); dns.set(name, rec); },
      deleteDnsRecord: async (name) => { await tick(); dns.delete(name); }
    };
    const waited = [];
    const writer = new PlatformDBDnsWriter({ platformDB: db, waitForPropagation: async (name, value) => { waited.push(value); } });
    await Promise.all([writer.create('_acme-challenge', 'wildcard-value'), writer.create('_acme-challenge', 'apex-value')]);
    assert.deepEqual(dns.get('_acme-challenge'), { txt: ['wildcard-value', 'apex-value'] });
    assert.deepEqual(waited.sort(), ['apex-value', 'wildcard-value']);
    await Promise.all([writer.remove('_acme-challenge', 'wildcard-value'), writer.remove('_acme-challenge', 'apex-value')]);
    assert.equal(dns.has('_acme-challenge'), false, 'both removed');
  });

  it('[DNSP9] a failed write goes to its own caller and does not hold the next one', async () => {
    const dns = new Map();
    let failNext = true;
    const db = {
      getDnsRecord: async (name) => dns.get(name) ?? null,
      setDnsRecord: async (name, rec) => {
        if (failNext) { failNext = false; throw new Error('store did not answer'); }
        dns.set(name, rec);
      },
      deleteDnsRecord: async (name) => { dns.delete(name); }
    };
    const writer = new PlatformDBDnsWriter({ platformDB: db, waitForPropagation: async () => {} });
    const [first, second] = await Promise.allSettled([writer.create('_acme-challenge', 'v1'), writer.create('_acme-challenge', 'v2')]);
    assert.equal(first.status, 'rejected');
    assert.match(first.reason.message, /store did not answer/);
    assert.equal(second.status, 'fulfilled');
    assert.deepEqual(dns.get('_acme-challenge'), { txt: ['v2'] });
  });

  it('[DNSP6] the waiter is built for the zone of dns.domain, and none without it', () => {
    const config = (v) => ({ get: (k) => (k === 'dns:domain' ? v : undefined) });
    assert.equal(typeof propagationWaiterFor(config('ex.com')), 'function');
    assert.equal(propagationWaiterFor(config(undefined)), null);
    assert.equal(propagationWaiterFor(config('')), null);
  });

  describe('[DNSPU] system lookup against UDP nameservers', () => {
    const servers = [];
    after(async () => { for (const s of servers) await new Promise((resolve) => s.close(resolve)); });

    /** A nameserver on 127.0.0.1 answering `values()` for the TXT of FQDN. */
    async function nameserver (values) {
      const server = dns2.createUDPServer((request, send) => {
        const response = dns2.Packet.createResponseFromRequest(request);
        const [question] = request.questions;
        if (question.type === dns2.Packet.TYPE.TXT && question.name.toLowerCase() === FQDN) {
          for (const v of values()) response.answers.push({ name: question.name, type: dns2.Packet.TYPE.TXT, class: dns2.Packet.CLASS.IN, ttl: 60, data: [Buffer.from(v)] });
        }
        send(response);
      });
      await server.listen(0, '127.0.0.1');
      servers.push(server);
      return '127.0.0.1:' + server.address().port;
    }

    it('[DNSP7] asks each nameserver directly: confirmed only once the second one serves the value', async () => {
      let secondHasIt = false;
      const first = await nameserver(() => [VALUE]);
      const second = await nameserver(() => (secondHasIt ? [VALUE] : []));
      const real = systemLookup({ queryTimeoutMs: 1000 });
      const lookup = {
        nameservers: async () => ['ns-a.ex.com', 'ns-b.ex.com'],
        addresses: async (host) => [host === 'ns-a.ex.com' ? first : second],
        txtAt: real.txtAt
      };
      assert.deepEqual(await real.txtAt(first, FQDN), [VALUE]);
      // No TXT there yet: the resolver rejects (NODATA), which the wait takes as "not yet".
      await assert.rejects(real.txtAt(second, FQDN), { code: 'ENODATA' });
      let rounds = 0;
      const result = await waitForTxtPropagation({
        zone: ZONE,
        fqdn: FQDN,
        value: VALUE,
        lookup,
        intervalMs: 20,
        timeoutMs: 5000,
        sleep: async (ms) => { if (++rounds === 2) secondHasIt = true; await new Promise((resolve) => setTimeout(resolve, ms)); }
      });
      assert.equal(result.confirmed, true);
      assert.ok(rounds >= 2, `waited for the second nameserver (${rounds} rounds)`);
    });
  });
});
