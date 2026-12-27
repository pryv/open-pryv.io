/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for rqliteProcess.buildArgs() — the pure function that builds
 * the argv passed to rqlited. Covers TLS flag passthrough + single-core
 * + DNS discovery argv shapes.
 *
 * These tests do NOT spawn rqlited and do not require network state (the
 * credentials file tests write to a temporary directory).
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { buildArgs, bootWarnings, raftTlsProblem, joinWithoutCoreIpProblem, raftStartMode, joinAddressesFrom, joinAddressesProblem, configuredJoinTargets, hasRaftState, start, stop, JOIN_PENDING_FILE, clearIncompleteJoin } = require('../src/rqliteProcess.ts');
const { readAuthConfig, basicAuthHeader, authFilePath, writeAuthFile, removeAuthFile, cleartextCredentialsWarning } = require('../src/auth.ts');

describe('[RQARGS] rqliteProcess.buildArgs', () => {
  const baseOpts = {
    coreId: 'core-a',
    dataDir: '/var/pryv/rqlite-data',
    httpPort: 4001,
    raftPort: 4002
  };

  describe('baseline (no TLS, no DNS discovery)', () => {
    it('includes node-id, http-addr, raft-addr and the data dir at the end', () => {
      const args = buildArgs(baseOpts);
      assert.deepEqual(args, [
        '-node-id', 'core-a',
        '-http-addr', '127.0.0.1:4001',
        '-http-adv-addr', '127.0.0.1:4001',
        '-raft-addr', '127.0.0.1:4002',
        '/var/pryv/rqlite-data'
      ]);
    });

    it('[RQHB1] multi-core keeps the HTTP API on loopback; Raft binds 0.0.0.0 and advertises coreIp (NAT-aware)', () => {
      const args = buildArgs({ ...baseOpts, coreIp: '10.0.0.5' });
      // The HTTP API is unauthenticated and no peer needs it.
      assert.equal(args[args.indexOf('-http-addr') + 1], '127.0.0.1:4001');
      assert(args.includes('-http-adv-addr'));
      assert.equal(args[args.indexOf('-http-adv-addr') + 1], '10.0.0.5:4001');
      // Raft listens on all interfaces; advertises the public IP to peers.
      // Binding the public IP directly fails on NAT'd clouds (EC2) where
      // the network interface only holds the private IP.
      assert.equal(args[args.indexOf('-raft-addr') + 1], '0.0.0.0:4002');
      assert(args.includes('-raft-adv-addr'));
      assert.equal(args[args.indexOf('-raft-adv-addr') + 1], '10.0.0.5:4002');
    });

    it('single-core (no coreIp) stays on loopback without -raft-adv-addr', () => {
      const args = buildArgs({ ...baseOpts });
      assert.equal(args[args.indexOf('-raft-addr') + 1], '127.0.0.1:4002');
      assert(!args.includes('-raft-adv-addr'));
    });

    it('single-core binds the HTTP API on loopback (unauthenticated API must not be public)', () => {
      const args = buildArgs({ ...baseOpts });
      assert.equal(args[args.indexOf('-http-addr') + 1], '127.0.0.1:4001');
    });

    it('[RQHB2] binds the HTTP API to the opted-in httpBindAddr (single- and multi-core)', () => {
      for (const coreIp of [null, '10.0.0.5']) {
        const args = buildArgs({ ...baseOpts, coreIp, httpBindAddr: '0.0.0.0' });
        assert.equal(args[args.indexOf('-http-addr') + 1], '0.0.0.0:4001');
      }
      const specific = buildArgs({ ...baseOpts, coreIp: '10.0.0.5', httpBindAddr: '10.0.0.5' });
      assert.equal(specific[specific.indexOf('-http-addr') + 1], '10.0.0.5:4001');
    });

    it('[RQHB3] brackets an IPv6 httpBindAddr and refuses one that carries a port', () => {
      const args = buildArgs({ ...baseOpts, httpBindAddr: '::' });
      assert.equal(args[args.indexOf('-http-addr') + 1], '[::]:4001');
      assert.throws(() => buildArgs({ ...baseOpts, httpBindAddr: '0.0.0.0:4001' }), /without a port/);
      assert.throws(() => buildArgs({ ...baseOpts, httpBindAddr: '' }), /httpBindAddr/);
    });

    it('never passes -raft-cluster-remove-shutdown (a restart is not a decommission)', () => {
      assert(!buildArgs({ ...baseOpts }).includes('-raft-cluster-remove-shutdown'));
      assert(!buildArgs({ ...baseOpts, coreIp: '10.0.0.5' }).includes('-raft-cluster-remove-shutdown'));
    });

    it('does not add any TLS flag when tls option is null', () => {
      const args = buildArgs({ ...baseOpts, tls: null });
      const tlsFlags = ['-node-ca-cert', '-node-cert', '-node-key', '-node-verify-client', '-node-verify-server-name'];
      for (const flag of tlsFlags) assert(!args.includes(flag), `unexpected ${flag} in ${args.join(' ')}`);
    });
  });

  describe('DNS discovery (multi-core)', () => {
    it('adds -disco-mode dns and -disco-config lsc.{domain} when dnsDomain + discoveryEnabled', () => {
      const args = buildArgs({ ...baseOpts, dnsDomain: 'mc.example.com', discoveryEnabled: true });
      assert(args.includes('-disco-mode'));
      assert.equal(args[args.indexOf('-disco-mode') + 1], 'dns');
      const discoConfig = JSON.parse(args[args.indexOf('-disco-config') + 1]);
      assert.equal(discoConfig.name, 'lsc.mc.example.com');
      assert.equal(discoConfig.port, 4002);
      assert.equal(args[args.indexOf('-bootstrap-expect') + 1], '1');
    });

    it('omits -disco-mode when dnsDomain is set but discoveryEnabled is false (single-core default)', () => {
      // Reproduces the boot deadlock: single-core has dns.domain set so the
      // embedded DNS can serve `<coreId>.<domain>`, but rqlited must NOT
      // wait for peer discovery via `lsc.<domain>` (the embedded DNS only
      // starts after rqlited is ready in master.js).
      const args = buildArgs({ ...baseOpts, dnsDomain: 'mc.example.com' });
      assert(!args.includes('-disco-mode'),
        `unexpected -disco-mode in single-core argv: ${args.join(' ')}`);
      assert(!args.includes('-bootstrap-expect'));
    });

    it('omits -disco-mode when dnsDomain is null (no domain at all)', () => {
      const args = buildArgs({ ...baseOpts });
      assert(!args.includes('-disco-mode'));
      assert(!args.includes('-bootstrap-expect'));
    });

    it('omits -disco-mode when discoveryEnabled is true but dnsDomain is null', () => {
      // Defensive: discovery without a domain to discover under is meaningless.
      const args = buildArgs({ ...baseOpts, discoveryEnabled: true });
      assert(!args.includes('-disco-mode'));
    });
  });

  describe('non-voter (read-only join)', () => {
    it('adds -raft-non-voter when nonVoter is true', () => {
      const args = buildArgs({ ...baseOpts, nonVoter: true });
      assert(args.includes('-raft-non-voter'));
    });

    it('does NOT add -raft-non-voter by default', () => {
      assert(!buildArgs({ ...baseOpts }).includes('-raft-non-voter'));
    });

    it('suppresses -bootstrap-expect for a non-voter under DNS discovery (both flags together is fatal in rqlited)', () => {
      const args = buildArgs({
        ...baseOpts, coreIp: '10.0.0.5', dnsDomain: 'mc.example.com', discoveryEnabled: true, nonVoter: true
      });
      assert(args.includes('-disco-mode'), 'non-voter still discovers via DNS');
      assert(args.includes('-raft-non-voter'));
      assert(!args.includes('-bootstrap-expect'),
        `non-voter must not get -bootstrap-expect: ${args.join(' ')}`);
    });

    it('a voter under DNS discovery still gets -bootstrap-expect', () => {
      const args = buildArgs({
        ...baseOpts, coreIp: '10.0.0.5', dnsDomain: 'mc.example.com', discoveryEnabled: true
      });
      assert.equal(args[args.indexOf('-bootstrap-expect') + 1], '1');
      assert(!args.includes('-raft-non-voter'));
    });

    it('keeps the data dir last even with -raft-non-voter', () => {
      const args = buildArgs({ ...baseOpts, nonVoter: true });
      assert.equal(args[args.length - 1], '/var/pryv/rqlite-data');
    });
  });

  describe('TLS', () => {
    const tls = {
      caFile: '/etc/pryv/tls/ca.crt',
      certFile: '/etc/pryv/tls/node.crt',
      keyFile: '/etc/pryv/tls/node.key'
    };

    it('adds -node-ca-cert, -node-cert and -node-key when tls is set', () => {
      const args = buildArgs({ ...baseOpts, tls });
      assert.equal(args[args.indexOf('-node-ca-cert') + 1], '/etc/pryv/tls/ca.crt');
      assert.equal(args[args.indexOf('-node-cert') + 1], '/etc/pryv/tls/node.crt');
      assert.equal(args[args.indexOf('-node-key') + 1], '/etc/pryv/tls/node.key');
    });

    it('adds -node-verify-client by default (mTLS is the point)', () => {
      const args = buildArgs({ ...baseOpts, tls });
      assert(args.includes('-node-verify-client'));
    });

    it('omits -node-verify-client when verifyClient: false', () => {
      const args = buildArgs({ ...baseOpts, tls: { ...tls, verifyClient: false } });
      assert(!args.includes('-node-verify-client'));
    });

    it('adds -node-verify-server-name when verifyServerName is set', () => {
      const args = buildArgs({ ...baseOpts, tls: { ...tls, verifyServerName: 'pryv-cluster' } });
      const idx = args.indexOf('-node-verify-server-name');
      assert(idx > -1);
      assert.equal(args[idx + 1], 'pryv-cluster');
    });

    it('omits -node-verify-server-name when not set (rqlite default applies)', () => {
      const args = buildArgs({ ...baseOpts, tls });
      assert(!args.includes('-node-verify-server-name'));
    });

    it('throws when tls is set but caFile is missing', () => {
      assert.throws(
        () => buildArgs({ ...baseOpts, tls: { certFile: tls.certFile, keyFile: tls.keyFile } }),
        /caFile.*certFile.*keyFile/i
      );
    });

    it('throws when tls is set but certFile is missing', () => {
      assert.throws(
        () => buildArgs({ ...baseOpts, tls: { caFile: tls.caFile, keyFile: tls.keyFile } }),
        /caFile.*certFile.*keyFile/i
      );
    });

    it('throws when tls is set but keyFile is missing', () => {
      assert.throws(
        () => buildArgs({ ...baseOpts, tls: { caFile: tls.caFile, certFile: tls.certFile } }),
        /caFile.*certFile.*keyFile/i
      );
    });

    it('puts the data dir after all TLS flags (must stay last)', () => {
      const args = buildArgs({ ...baseOpts, tls });
      assert.equal(args[args.length - 1], '/var/pryv/rqlite-data');
    });
  });

  describe('boot warnings', () => {
    const tls = { caFile: '/tls/ca.crt', certFile: '/tls/node.crt', keyFile: '/tls/node.key' };

    it('[RQTW1] warns when the HTTP API is bound to a non-loopback address', () => {
      const warnings = bootWarnings({ httpBindAddr: '0.0.0.0', httpPort: 4001, coreIp: '10.0.0.5', tls });
      assert.equal(warnings.length, 1, JSON.stringify(warnings));
      assert.match(warnings[0], /0\.0\.0\.0:4001.*unauthenticated/);
    });

    it('[RQTW2] says nothing for the loopback default or an explicit loopback address', () => {
      for (const httpBindAddr of [null, undefined, '127.0.0.1', 'localhost', '::1', '[::1]']) {
        assert.deepEqual(bootWarnings({ httpBindAddr, coreIp: '10.0.0.5', tls }), [], String(httpBindAddr));
      }
      assert.deepEqual(bootWarnings({}), [], 'single-core default');
    });

    it('[RQTW3] a multi-core node without Raft TLS is no longer a warning (it is refused, see raftTlsProblem)', () => {
      assert.deepEqual(bootWarnings({ coreIp: '10.0.0.5', tls: null }), []);
    });
  });

  describe('raftTlsProblem', () => {
    const tls = { caFile: '/tls/ca.crt', certFile: '/tls/node.crt', keyFile: '/tls/node.key' };

    it('[RQRT1] refuses a multi-core node that spawns its own rqlited without Raft TLS', () => {
      for (const t of [null, undefined]) {
        const problem = raftTlsProblem({ coreIp: '10.0.0.5', tls: t });
        assert.equal(typeof problem, 'string', String(t));
        assert.match(problem, /multi-core node \(core\.ip is set\) without Raft TLS/);
        assert.match(problem, /refuses to start/);
        assert.match(problem, /node bin\/bootstrap\.js init-ca-holder/);
        assert.match(problem, /SINGLE-TO-MULTIPLE\.md/);
        assert.match(problem, /storages\.engines\.rqlite\.tls/);
      }
      assert.equal(typeof raftTlsProblem({ coreIp: '10.0.0.5', tls: null, external: false, platformEngine: 'rqlite' }), 'string');
    });

    it('[RQRT2] accepts single-core, an external rqlited, a PostgreSQL platform engine and a node with TLS', () => {
      for (const coreIp of [null, undefined, '']) {
        assert.equal(raftTlsProblem({ coreIp, tls: null }), null, 'single-core: ' + String(coreIp));
      }
      assert.equal(raftTlsProblem({ coreIp: '10.0.0.5', tls: null, external: true }), null, 'external');
      assert.equal(raftTlsProblem({ coreIp: '10.0.0.5', tls: null, platformEngine: 'postgresql' }), null, 'postgresql platform');
      assert.equal(raftTlsProblem({ coreIp: '10.0.0.5', tls }), null, 'tls set');
    });
  });

  describe('HTTP API credentials', () => {
    const auth = { username: 'pryv', password: 'a-long-random-password-0123456789', enforce: true };
    const authFile = '/var/pryv/rqlite-data.auth.json';

    it('[RQAU1] adds -auth <file> and -join-as <username> when enforced, before the data dir, never the password', () => {
      const args = buildArgs({ ...baseOpts, auth, authFile });
      assert.equal(args[args.indexOf('-auth') + 1], authFile);
      assert.equal(args[args.indexOf('-join-as') + 1], 'pryv');
      assert.equal(args[args.length - 1], '/var/pryv/rqlite-data');
      assert(!args.join(' ').includes(auth.password), 'the argv never holds the password');
      // Multi-core with TLS and discovery: same flags, data dir still last.
      const multi = buildArgs({
        ...baseOpts,
        coreIp: '10.0.0.5',
        dnsDomain: 'mc.example.com',
        discoveryEnabled: true,
        tls: { caFile: '/tls/ca.crt', certFile: '/tls/node.crt', keyFile: '/tls/node.key' },
        auth: { ...auth, username: 'core_user-1' },
        authFile
      });
      assert.equal(multi[multi.indexOf('-join-as') + 1], 'core_user-1');
      assert.equal(multi[multi.length - 1], '/var/pryv/rqlite-data');
      assert.throws(() => buildArgs({ ...baseOpts, auth }), /no credentials file path/);
    });

    it('[RQAU2] no credential flag without a password, with enforce: false, or with auth null', () => {
      const cases = [
        { auth: readAuthConfig({ password: '' }), authFile },
        { auth: readAuthConfig({ password: auth.password, enforce: false }), authFile },
        { auth: null, authFile },
        {}
      ];
      for (const extra of cases) {
        const args = buildArgs({ ...baseOpts, ...extra });
        assert(!args.includes('-auth'), JSON.stringify(extra));
        assert(!args.includes('-join-as'), JSON.stringify(extra));
      }
    });

    it('[RQAU3] the credentials file: content, mode 0600, rewritten on change, removed when off; config shapes', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rqlite-auth-file-'));
      try {
        const dataDir = path.join(dir, 'rqlite-data');
        const file = authFilePath(dataDir + '/');
        assert.equal(file, dataDir + '.auth.json', 'a sibling of the data dir');
        writeAuthFile(file, auth);
        assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [
          { username: 'pryv', password: auth.password, perms: ['all'] },
          { username: '*', perms: ['ready'] }
        ]);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        writeAuthFile(file, { username: 'other', password: 'another-password-0123456789abcdef' });
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].username, 'other');
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temporary file left');
        removeAuthFile(file);
        assert(!fs.existsSync(file));
        removeAuthFile(file); // absent: no error
        const blocker = path.join(dir, 'a-file');
        fs.writeFileSync(blocker, '');
        assert.throws(() => writeAuthFile(path.join(blocker, 'x.auth.json'), auth),
          /cannot write the rqlite credentials file .*a-file\/x\.auth\.json/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }

      // readAuthConfig
      assert.equal(readAuthConfig(undefined), null);
      assert.equal(readAuthConfig(null), null);
      assert.equal(readAuthConfig({ password: '' }), null);
      assert.equal(readAuthConfig({ username: 'pryv', enforce: true }), null);
      assert.deepEqual(readAuthConfig({ password: 'p' }), { username: 'pryv', password: 'p', enforce: true });
      assert.deepEqual(readAuthConfig({ password: 'p', username: 'a_b-C9', enforce: 'false' }), { username: 'a_b-C9', password: 'p', enforce: false });
      assert.throws(() => readAuthConfig({ password: 'p', username: 'user:name' }), /auth\.username must match/);
      assert.throws(() => readAuthConfig({ password: 'p', username: 'x'.repeat(65) }), /auth\.username must match/);
      assert.throws(() => readAuthConfig({ password: 12345 }), /auth\.password must be a string/);
      assert.throws(() => readAuthConfig({ password: 'line\nbreak' }), /auth\.password must not contain a control character/);
      assert.throws(() => readAuthConfig({ password: 'p', enforce: 'yes' }), /auth\.enforce must be true or false/);
      assert.throws(() => readAuthConfig({ password: 'p', enforce: 1 }), /auth\.enforce must be true or false/);
      assert.throws(() => readAuthConfig('p'), /storages\.engines\.rqlite\.auth must be an object/);
      assert.equal(basicAuthHeader({ username: 'pryv', password: 'p:w' }), 'Basic ' + Buffer.from('pryv:p:w').toString('base64'));
    });

    it('[RQAU3B] boot warning of a non-loopback HTTP API says whether credentials are required', () => {
      const open = bootWarnings({ httpBindAddr: '0.0.0.0', httpPort: 4001 });
      assert.match(open[0], /unauthenticated/);
      const closed = bootWarnings({ httpBindAddr: '0.0.0.0', httpPort: 4001, auth });
      assert.equal(closed.length, 1);
      assert.doesNotMatch(closed[0], /unauthenticated/);
      assert.match(closed[0], /requires credentials, sent in clear text/);
      const sentOnly = bootWarnings({ httpBindAddr: '0.0.0.0', httpPort: 4001, auth: { ...auth, enforce: false } });
      assert.match(sentOnly[0], /unauthenticated/);
    });

    it('[RQAU3C] a wrong shape is reported by its kind, never its value (a password written one level too high)', () => {
      const secret = 'a-password-written-in-the-wrong-place-0123';
      const cases = [
        [secret, /storages\.engines\.rqlite\.auth must be an object with a password \(got a string\)/],
        [[secret], /auth must be an object with a password \(got an array\)/],
        [{ password: 'p', username: secret + ':x' }, /auth\.username must match \[A-Za-z0-9_-\]\{1,64\} \(got a string\)/],
        [{ password: 'p', username: 4242 }, /auth\.username must match .* \(got a number\)/],
        [{ password: 'p', enforce: secret }, /auth\.enforce must be true or false \(got a string\)/]
      ];
      for (const [raw, expected] of cases) {
        let message = null;
        try { readAuthConfig(raw); } catch (err) { message = err.message; }
        assert.match(message, expected);
        assert(!message.includes(secret) && !message.includes('4242'), message);
      }
    });

    it('[RQAU3D] credentials over plain http to another host are warned; loopback, https or no credentials are not', () => {
      for (const url of ['http://10.0.0.7:4001', 'http://rqlite.internal:4001', 'HTTP://192.0.2.5', 'http://[2001:db8::1]:4001']) {
        const warning = cleartextCredentialsWarning(url, auth);
        assert.match(warning, /plain http to a host that is not this machine: the rqlite credentials .* cross the network in clear/, url);
        assert(!warning.includes(auth.password));
      }
      for (const url of ['http://localhost:4001', 'http://127.0.0.1:4001', 'http://127.1.2.3:4001', 'http://[::1]:4001', 'https://rqlite.internal:4001', 'not a url', '', null]) {
        assert.equal(cleartextCredentialsWarning(url, auth), null, String(url));
      }
      assert.equal(cleartextCredentialsWarning('http://10.0.0.7:4001', null), null, 'no credentials, nothing sent');
      assert.doesNotMatch(cleartextCredentialsWarning('http://user:pw@10.0.0.7:4001', auth), /user|pw@/, 'no URL userinfo in the message');
    });

    it('[RQAU3E] temporary files of an interrupted write are removed by the next write or removal', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rqlite-auth-tmp-'));
      try {
        const file = authFilePath(path.join(dir, 'rqlite-data'));
        const stale = [file + '.12345.tmp', file + '.99.tmp'];
        const unrelated = [file + '.bak', file + '.x.tmp', path.join(dir, 'other.json.1.tmp')];
        for (const f of [...stale, ...unrelated]) fs.writeFileSync(f, 'x');
        writeAuthFile(file, auth);
        for (const f of stale) assert(!fs.existsSync(f), f);
        for (const f of unrelated) assert(fs.existsSync(f), 'kept: ' + f);
        fs.writeFileSync(stale[0], 'x');
        assert.equal(removeAuthFile(file), true, 'the file was there');
        assert(!fs.existsSync(stale[0]));
        assert(!fs.existsSync(file));
        assert.equal(removeAuthFile(file), false, 'absent');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('voting core with an empty data dir: join, never a cluster of its own', () => {
    const multi = { dnsDomain: 'mc.example.com', discoveryEnabled: true };

    it('[RQJN1] the start mode: only the first core allowed to bootstrap, a non-voter or a node holding Raft state gets the discovery flags', () => {
      assert.equal(raftStartMode({ hasRaftState: false }), 'standalone');
      assert.equal(raftStartMode({ dnsDomain: 'mc.example.com', hasRaftState: false }), 'standalone');
      assert.equal(raftStartMode({ ...multi, hasRaftState: false }), 'join');
      assert.equal(raftStartMode({ ...multi, hasRaftState: false, bootstrapCluster: false }), 'join');
      assert.equal(raftStartMode({ ...multi, hasRaftState: false, bootstrapCluster: true }), 'discovery');
      assert.equal(raftStartMode({ ...multi, hasRaftState: true }), 'discovery');
      assert.equal(raftStartMode({ ...multi, hasRaftState: false, nonVoter: true }), 'discovery');
    });

    it('[RQJN2] a joining core gets -join to the other cores and neither discovery nor -bootstrap-expect', () => {
      const args = buildArgs({ ...baseOpts, ...multi, coreIp: '10.0.0.5', joinAddresses: ['10.0.0.6:4002', '10.0.0.7:4002'] });
      assert.equal(args[args.indexOf('-join') + 1], '10.0.0.6:4002,10.0.0.7:4002');
      assert(!args.includes('-disco-mode'), args.join(' '));
      assert(!args.includes('-bootstrap-expect'), args.join(' '));
      assert.equal(args[args.length - 1], '/var/pryv/rqlite-data');
      assert.throws(() => buildArgs({ ...baseOpts, ...multi, joinAddresses: [] }), /no other core to join/);
    });

    it('[RQJN3] the join addresses are the other cores of lsc.<domain>, on the Raft port', () => {
      assert.deepEqual(joinAddressesFrom(['10.0.0.5', '10.0.0.6', '10.0.0.6', '10.0.0.7'], '10.0.0.5', 4002), ['10.0.0.6:4002', '10.0.0.7:4002']);
      assert.deepEqual(joinAddressesFrom(['10.0.0.5'], '10.0.0.5', 4002), []);
      assert.deepEqual(joinAddressesFrom(['fd00::1'], null, 4102), ['[fd00::1]:4102']);
    });

    it('[RQJN4] start() refuses a voting core with an empty data dir and no other core to join, before rqlited is spawned, and says how to bootstrap the first core', async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rqjn-'));
      const opts = {
        ...baseOpts,
        ...multi,
        dataDir,
        coreIp: '10.0.0.5',
        binPath: path.join(dataDir, 'no-rqlited'),
        tls: { caFile: '/tls/ca.crt', certFile: '/tls/node.crt', keyFile: '/tls/node.key' },
        bootstrapCluster: false,
        log () {},
        warn () {}
      };
      try {
        await assert.rejects(start({ ...opts, resolveLsc: async () => ['10.0.0.5'] }),
          (err) => /lists no other core/.test(err.message) && /bootstrapCluster: true/.test(err.message));
        await assert.rejects(start({ ...opts, resolveLsc: async () => { throw new Error('ENOTFOUND'); } }),
          (err) => /could not be resolved \(ENOTFOUND\)/.test(err.message) && /bootstrapCluster: true/.test(err.message));
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    });

    it('[RQJN5] a data dir holding Raft state (raft.db) counts as a restart', () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rqjn-'));
      try {
        assert.equal(hasRaftState(dataDir), false);
        fs.writeFileSync(path.join(dataDir, 'raft.db'), '');
        assert.equal(hasRaftState(dataDir), true);
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    });
  });

  describe('core without DNS discovery: join through storages.engines.rqlite.joinAddresses', () => {
    const tls = { caFile: '/tls/ca.crt', certFile: '/tls/node.crt', keyFile: '/tls/node.key' };

    it('[DLJN1] the start mode: join addresses on an empty data dir join (voter or non-voter); Raft state, bootstrapCluster or DNS discovery win', () => {
      assert.equal(raftStartMode({ hasRaftState: false, hasJoinAddresses: true }), 'join-configured');
      assert.equal(raftStartMode({ hasRaftState: false, hasJoinAddresses: true, nonVoter: true }), 'join-configured');
      assert.equal(raftStartMode({ hasRaftState: true, hasJoinAddresses: true }), 'standalone');
      assert.equal(raftStartMode({ hasRaftState: false, hasJoinAddresses: true, bootstrapCluster: true }), 'standalone');
      assert.equal(raftStartMode({ hasRaftState: false, hasJoinAddresses: false }), 'standalone');
      assert.equal(raftStartMode({ dnsDomain: 'mc.example.com', discoveryEnabled: true, hasRaftState: false, hasJoinAddresses: true }), 'join');
    });

    it('[DLJN2] the configured addresses: validated, the Raft port added to a bare host, this core and duplicates left out', () => {
      assert.equal(joinAddressesProblem(null), null);
      assert.equal(joinAddressesProblem([]), null);
      assert.equal(joinAddressesProblem(['10.0.0.5:4002', 'core-a.lan', '[fd00::1]:4102', 'fd00::2']), null);
      assert.equal(joinAddressesProblem('10.0.0.5:4002, 10.0.0.6:4002'), null, 'an environment override (comma-separated)');
      assert.match(joinAddressesProblem({ a: 1 }), /must be a list/);
      assert.match(joinAddressesProblem([4002]), /must be a list/);
      assert.match(joinAddressesProblem(['http://10.0.0.5:4002']), /is not a Raft address/);
      assert.match(joinAddressesProblem(['10.0.0.5:99999']), /is not a Raft address/);
      assert.deepEqual(configuredJoinTargets(['10.0.0.5:4002', '10.0.0.6', '10.0.0.6:4002', '[fd00::1]:4102', 'fd00::2'], '10.0.0.5', 4002),
        ['10.0.0.6:4002', '[fd00::1]:4102', '[fd00::2]:4002']);
      assert.deepEqual(configuredJoinTargets(['10.0.0.5:4102'], '10.0.0.5', 4002), ['10.0.0.5:4102'], 'another port of the same host is another node');
      assert.deepEqual(configuredJoinTargets(null, '10.0.0.5', 4002), []);
      assert.throws(() => configuredJoinTargets(['not an address'], null, 4002), /is not a Raft address/);
    });

    it('[DLJN3] the join keeps Raft mTLS and the credentials of the DNS path: -join, -raft-non-voter, -node-* and -join-as', () => {
      const args = buildArgs({
        ...baseOpts,
        coreIp: '10.0.0.6',
        nonVoter: true,
        joinAddresses: ['10.0.0.5:4002'],
        tls,
        auth: { username: 'pryv', password: 'secret', enforce: true },
        authFile: '/var/pryv/rqlite-data/auth.json'
      });
      assert.equal(args[args.indexOf('-join') + 1], '10.0.0.5:4002');
      assert(args.includes('-raft-non-voter'), args.join(' '));
      assert.equal(args[args.indexOf('-node-ca-cert') + 1], '/tls/ca.crt');
      assert.equal(args[args.indexOf('-node-cert') + 1], '/tls/node.crt');
      assert.equal(args[args.indexOf('-node-key') + 1], '/tls/node.key');
      assert(args.includes('-node-verify-client'), args.join(' '));
      assert.equal(args[args.indexOf('-join-as') + 1], 'pryv');
      assert(!args.includes('-disco-mode'), args.join(' '));
      assert(!args.includes('-bootstrap-expect'), args.join(' '));
      assert.equal(args[args.indexOf('-raft-adv-addr') + 1], '10.0.0.6:4002');
      // Without TLS or enforced credentials: neither set of flags.
      const plain = buildArgs({ ...baseOpts, coreIp: '10.0.0.6', joinAddresses: ['10.0.0.5:4002'] });
      assert(!plain.includes('-node-ca-cert') && !plain.includes('-join-as'), plain.join(' '));
      assert(!plain.includes('-raft-non-voter'), 'a voter');
    });

    /**
     * A port free on 127.0.0.1 right now, chosen by the system. A random pick
     * (formerly in 47000-48999) can fall in the ephemeral range and collide
     * with a connection of another process: the fake then cannot listen and
     * exits before becoming ready.
     */
    function freePort () {
      return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const { port } = server.address();
          server.close(() => resolve(port));
        });
      });
    }

    /** start() with a fake rqlited that records its argv and exits; resolves with that argv. */
    async function argvOfStart (opts) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dljn-'));
      const argvFile = path.join(dir, 'argv.json');
      const bin = path.join(dir, 'fake-rqlited');
      fs.writeFileSync(bin, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\nprocess.exit(3);\n`, { mode: 0o755 });
      const dataDir = path.join(dir, 'data');
      try {
        let error = null;
        try {
          await start({ ...baseOpts, binPath: bin, dataDir, httpPort: await freePort(), log () {}, warn () {}, ...opts(dataDir) });
        } catch (err) { error = err; }
        return { argv: fs.existsSync(argvFile) ? JSON.parse(fs.readFileSync(argvFile, 'utf8')) : null, error };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    /**
     * A fake rqlited that, like the real one, creates `raft.db` in its data dir
     * when it opens its store, then either exits (a failed join: mode `fail`)
     * or answers /readyz and /status on its -http-addr port until SIGTERM
     * (mode `ready`). Every argv is appended to `argvs()`.
     */
    async function fakeRqlited () {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dljn-fake-'));
      const argvFile = path.join(dir, 'argv.jsonl');
      const modeFile = path.join(dir, 'mode');
      const bin = path.join(dir, 'fake-rqlited');
      fs.writeFileSync(bin, [
        `#!${process.execPath}`,
        'const fs = require("fs"); const path = require("path");',
        'const args = process.argv.slice(2);',
        `fs.appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args) + "\\n");`,
        'const dataDir = args[args.length - 1];',
        'fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, "raft.db"), "");',
        `if (fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim() !== "ready") process.exit(3);`,
        'const port = Number(args[args.indexOf("-http-addr") + 1].split(":").pop());',
        'require("http").createServer((req, res) => { res.setHeader("content-type", "application/json");',
        '  res.end(req.url.startsWith("/status") ? JSON.stringify({ os: { pid: process.pid } }) : "{}"); }).listen(port, "127.0.0.1");',
        'process.on("SIGTERM", () => process.exit(0));'
      ].join('\n'), { mode: 0o755 });
      const dataDir = path.join(dir, 'data');
      // Not the default ports: a start that finds the marker checks that no
      // process listens on them (a real rqlited may run on this machine).
      const httpPort = await freePort();
      const raftPort = await freePort();
      const warns = [];
      return {
        dataDir,
        httpPort,
        raftPort,
        warns,
        argvs: () => fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [],
        async start (mode, opts) {
          fs.writeFileSync(modeFile, mode);
          try {
            await start({ ...baseOpts, binPath: bin, dataDir, httpPort, raftPort, log () {}, warn: (m) => warns.push(m), ...opts });
            return null;
          } catch (err) { return err; }
        },
        cleanup () { fs.rmSync(dir, { recursive: true, force: true }); }
      };
    }
    const joinOf = (argv) => argv.includes('-join') ? argv[argv.indexOf('-join') + 1] : null;
    const pending = (f) => fs.existsSync(path.join(f.dataDir, JOIN_PENDING_FILE));

    it('[DLJN4] a failed first join (raft.db left behind) does not count as Raft state: the next start joins again; ready removes the marker', async function () {
      this.timeout(20000);
      const f = await fakeRqlited();
      const member = { coreIp: '10.0.0.6', nonVoter: true, tls, bootstrapCluster: false, configuredJoinAddresses: ['10.0.0.5:4002'] };
      try {
        const err = await f.start('fail', member);
        assert.match(err.message, /rqlited exited before becoming ready \(code=3/);
        assert.match(err.message, /join to the platform's cluster through 10\.0\.0\.5:4002 failed/);
        assert.match(err.message, /storages\.engines\.rqlite\.auth/, 'no credentials: named as a cause');
        assert(fs.existsSync(path.join(f.dataDir, 'raft.db')) && pending(f), 'raft.db and the marker left behind');
        // An unrelated file in a (shared) data dir is never removed.
        fs.writeFileSync(path.join(f.dataDir, 'operator-notes.txt'), 'keep me');
        // A supervisor restarts the core: still a join, not a restart from that raft.db.
        const again = await f.start('fail', member);
        assert.match(again.message, /join to the platform's cluster through 10\.0\.0\.5:4002 failed/);
        assert.match(f.warns.join('\n'), /never completed its join to the platform's cluster .*removing what rqlited left there \(.*raft\.db/);
        assert.doesNotMatch(f.warns.join('\n'), /operator-notes/);
        assert.equal(fs.readFileSync(path.join(f.dataDir, 'operator-notes.txt'), 'utf8'), 'keep me');
        // Once the cluster is reachable: joins, becomes ready, the marker goes.
        assert.equal(await f.start('ready', member), null);
        assert.equal(pending(f), false, 'marker removed once ready');
        await stop(() => {});
        // A later restart holds Raft state (and no marker): no -join.
        assert.equal(await f.start('ready', member), null);
        await stop(() => {});
        assert.deepEqual(f.argvs().map(joinOf), ['10.0.0.5:4002', '10.0.0.5:4002', '10.0.0.5:4002', null]);
        assert(f.argvs().every((a) => a.includes('-raft-non-voter')));
      } finally {
        await stop(() => {});
        f.cleanup();
      }
    });

    it('[DLJNB] a voter whose first join failed joins again on restart, never bootstraps a cluster of its own', async function () {
      this.timeout(20000);
      const f = await fakeRqlited();
      try {
        await f.start('fail', { coreIp: '10.0.0.6', tls, bootstrapCluster: false, configuredJoinAddresses: ['10.0.0.5:4002'] });
        await f.start('fail', { coreIp: '10.0.0.6', tls, bootstrapCluster: false, configuredJoinAddresses: ['10.0.0.5:4002'] });
        const [first, second] = f.argvs();
        assert.equal(joinOf(first), '10.0.0.5:4002');
        assert.equal(joinOf(second), '10.0.0.5:4002', 'the restart still joins: ' + second.join(' '));
        assert(!second.includes('-raft-non-voter') && !second.includes('-bootstrap-expect'));
      } finally {
        f.cleanup();
      }
    });

    it('[DLJNC] the DNS join mode too: a voter whose join failed joins again, without -bootstrap-expect', async function () {
      this.timeout(20000);
      const f = await fakeRqlited();
      const opts = {
        coreIp: '10.0.0.6',
        tls,
        bootstrapCluster: false,
        dnsDomain: 'mc.example.com',
        discoveryEnabled: true,
        configuredJoinAddresses: null,
        resolveLsc: async () => ['10.0.0.5', '10.0.0.6']
      };
      try {
        await f.start('fail', opts);
        await f.start('fail', opts);
        const [first, second] = f.argvs();
        assert.equal(joinOf(first), `10.0.0.5:${f.raftPort}`);
        assert.equal(joinOf(second), `10.0.0.5:${f.raftPort}`, second.join(' '));
        assert(!second.includes('-disco-mode') && !second.includes('-bootstrap-expect'), 'never the bootstrap flags: ' + second.join(' '));
      } finally {
        f.cleanup();
      }
    });

    it('[DLJNE] clearing an incomplete join removes rqlited\'s own entries and the marker only', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dljne-'));
      try {
        const own = ['raft.db', 'db.sqlite', 'db.sqlite-shm', 'db.sqlite-wal', JOIN_PENDING_FILE];
        for (const name of own) fs.writeFileSync(path.join(dir, name), '');
        for (const name of ['raft', 'wsnapshots', 'rsnapshots', 'extensions', 'metrics']) fs.mkdirSync(path.join(dir, name, 'sub'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'other.txt'), 'x');
        fs.mkdirSync(path.join(dir, 'backups'));
        const removed = clearIncompleteJoin(dir);
        assert.deepEqual(removed.sort(), [...own, 'raft', 'wsnapshots', 'rsnapshots', 'extensions', 'metrics'].sort());
        assert.deepEqual(fs.readdirSync(dir).sort(), ['backups', 'other.txt']);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('[DLJNF] a leftover marker while a process still listens on this core\'s HTTP or Raft port: refused, nothing removed; once it is gone, the start clears and joins', async function () {
      this.timeout(20000);
      const net = require('node:net');
      const http = require('node:http');
      const f = await fakeRqlited();
      const member = { coreIp: '10.0.0.6', nonVoter: true, tls, bootstrapCluster: false, configuredJoinAddresses: ['10.0.0.5:4002'] };
      const listen = (server, port) => new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve(server));
      });
      const close = (server) => new Promise((resolve) => server.close(() => resolve()));
      let orphan = null;
      try {
        await f.start('fail', member);
        assert(fs.existsSync(path.join(f.dataDir, 'raft.db')) && pending(f));
        // An rqlited of the previous start, still running: answers /status on the HTTP port.
        orphan = await listen(http.createServer((req, res) => res.end(JSON.stringify({ os: { pid: 4242 } }))), f.httpPort);
        let err = await f.start('ready', member);
        assert.match(err.message, new RegExp(`never completed its join .*a process still listens on port ${f.httpPort} \\(an rqlited, pid 4242\\)`));
        assert.match(err.message, /Nothing was removed\. Stop it before starting the master/);
        await close(orphan);
        // Only the Raft port held.
        orphan = await listen(net.createServer((s) => s.destroy()), f.raftPort);
        err = await f.start('ready', member);
        assert.match(err.message, new RegExp(`a process still listens on port ${f.raftPort}: most likely the rqlited of that start`));
        await close(orphan);
        // A listener that accepts on the HTTP port and never answers: refused without waiting for an answer.
        const silent = [];
        orphan = await listen(net.createServer((s) => silent.push(s)), f.httpPort);
        const t0 = Date.now();
        err = await f.start('ready', member);
        assert(Date.now() - t0 < 10000, 'not held by a listener that never answers: ' + (Date.now() - t0) + ' ms');
        assert.match(err.message, new RegExp(`a process still listens on port ${f.httpPort}: most likely the rqlited of that start`));
        for (const s of silent) s.destroy();
        await close(orphan);
        orphan = null;
        assert(fs.existsSync(path.join(f.dataDir, 'raft.db')) && pending(f), 'nothing removed while a process held the ports');
        assert.doesNotMatch(f.warns.join('\n'), /removing what rqlited left there/);
        assert.equal(f.argvs().length, 1, 'rqlited was not spawned while refused');
        // Once nothing listens: cleared, joins, ready.
        assert.equal(await f.start('ready', member), null);
        assert.equal(pending(f), false);
        assert.match(f.warns.join('\n'), /removing what rqlited left there \(.*raft\.db/);
      } finally {
        if (orphan != null) {
          orphan.closeAllConnections?.();
          await close(orphan);
        }
        await stop(() => {});
        f.cleanup();
      }
    });

    it('[DLJNG] joinWithoutCoreIpProblem: join addresses need core.ip without DNS discovery; not judged for an external rqlite or another platform engine', () => {
      const refused = joinWithoutCoreIpProblem({ joinAddresses: ['10.0.0.5:4002'] });
      assert.match(refused, /^rqlite: storages\.engines\.rqlite\.joinAddresses is set but core\.ip is not/);
      assert.equal(joinWithoutCoreIpProblem({ joinAddresses: '10.0.0.5:4002' }), refused, 'an environment override');
      for (const ok of [
        { joinAddresses: ['10.0.0.5:4002'], coreIp: '10.0.0.6' },
        { joinAddresses: [] },
        { joinAddresses: null },
        { joinAddresses: ['10.0.0.5:4002'], dnsDomain: 'mc.example.com', discoveryEnabled: true },
        { joinAddresses: ['10.0.0.5:4002'], external: true },
        { joinAddresses: ['10.0.0.5:4002'], platformEngine: 'postgresql' }
      ]) {
        assert.equal(joinWithoutCoreIpProblem(ok), null, JSON.stringify(ok));
      }
      assert.match(joinWithoutCoreIpProblem({ joinAddresses: ['10.0.0.5:4002'], dnsDomain: 'mc.example.com' }), /core\.ip is not/,
        'dns.domain without discovery: no DNS join');
    });

    it('[DLJND] join addresses without core.ip are refused before rqlited is spawned', async () => {
      const f = await fakeRqlited();
      try {
        const err = await f.start('fail', { tls: null, bootstrapCluster: false, configuredJoinAddresses: ['10.0.0.5:4002'] });
        assert.match(err.message, /joinAddresses is set but core\.ip is not/);
        assert.deepEqual(f.argvs(), []);
      } finally {
        f.cleanup();
      }
    });

    it('[DLJN5] start() refuses a non-voter with an empty data dir and nothing to join, and a list naming only this core, before rqlited is spawned', async () => {
      const none = await argvOfStart(() => ({ coreIp: '10.0.0.6', nonVoter: true, tls, bootstrapCluster: false, configuredJoinAddresses: null }));
      assert.equal(none.argv, null, 'rqlited was not spawned');
      assert.match(none.error.message, /non-voter \(core\.nonVoter\) starting with an empty Raft data dir/);
      assert.match(none.error.message, /storages\.engines\.rqlite\.joinAddresses/);
      const self = await argvOfStart(() => ({ coreIp: '10.0.0.6', tls, bootstrapCluster: false, configuredJoinAddresses: ['10.0.0.6:4002'] }));
      assert.equal(self.argv, null);
      assert.match(self.error.message, /lists only its own Raft address/);
      const bad = await argvOfStart(() => ({ coreIp: '10.0.0.6', tls, bootstrapCluster: false, configuredJoinAddresses: ['https://x'] }));
      assert.equal(bad.argv, null);
      assert.match(bad.error.message, /is not a Raft address/);
    });
  });

  describe('combined: multi-core + mTLS', () => {
    it('includes both DNS discovery flags and TLS flags', () => {
      const args = buildArgs({
        ...baseOpts,
        coreIp: '10.0.0.5',
        dnsDomain: 'mc.example.com',
        discoveryEnabled: true,
        tls: {
          caFile: '/tls/ca.crt',
          certFile: '/tls/node.crt',
          keyFile: '/tls/node.key'
        }
      });
      assert(args.includes('-disco-mode'));
      assert(args.includes('-node-ca-cert'));
      assert(args.includes('-node-verify-client'));
      assert.equal(args[args.indexOf('-raft-addr') + 1], '0.0.0.0:4002');
      assert.equal(args[args.indexOf('-raft-adv-addr') + 1], '10.0.0.5:4002');
      assert.equal(args[args.indexOf('-bootstrap-expect') + 1], '1');
      assert.equal(args[args.length - 1], '/var/pryv/rqlite-data');
    });
  });
});

describe('[RQOS] rqliteProcess.ownRqlitedStartRefusal', () => {
  it('[RQOS1] the rqlited a tool starts for itself: only on a core that has run, is not running, as its user', () => {
    const { ownRqlitedStartRefusal } = require('../src/rqliteProcess.ts');
    const ok = {
      url: 'http://localhost:4001',
      dataDir: '/var/pryv/rqlite-data',
      raftPort: 4002,
      httpAnswers: false,
      raftAnswers: false,
      hasRaftState: true,
      joinPending: false,
      uid: 501,
      dataDirOwner: 501
    };
    const why = (change) => ownRqlitedStartRefusal({ ...ok, ...change });
    assert.equal(why({}), null, 'a core that has run, stopped, run by its user');
    assert.equal(why({ uid: null }), null, 'no uid on this platform: not compared');
    assert.match(why({ httpAnswers: true }), /answers at http:\/\/localhost:4001: there is nothing to start/);
    assert.match(why({ raftAnswers: true }), /holds this core's Raft port 4002: the core is starting, or an rqlited/);
    assert.match(why({ raftAnswers: true, hasRaftState: false }), /Raft port/, 'a held Raft port first');
    assert.match(why({ hasRaftState: false }),
      /never completed a start \(no Raft state in \/var\/pryv\/rqlite-data\).*Start the core first/);
    assert.match(why({ hasRaftState: false, dataDirOwner: null }), /never completed a start/, 'no data dir');
    assert.match(why({ joinPending: true }),
      /never completed its join .*join-pending in \/var\/pryv\/rqlite-data.*Start the core first/);
    assert.match(why({ uid: 0 }), /belongs to uid 501 and this tool runs as uid 0: run it as the user the core runs/);
  });
});
