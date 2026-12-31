/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [ADSC] the checks summary of the setup page: what blocks DNS delegation and
 * certificate issuance, per topology; no secret value in any check.
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { setupChecks } from '../../src/admin/setupChecks.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULTS = yaml.load(fs.readFileSync(path.resolve(here, '../../../../config/default-config.yml'), 'utf8'));
const NOW = Date.UTC(2026, 10, 26);

function config (overrides = {}) {
  return {
    get (key) {
      if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
      return key.split(':').reduce((o, k) => (o == null ? undefined : o[k]), DEFAULTS);
    }
  };
}

function run (overrides, extra = {}) {
  const checks = setupChecks({ config: config(overrides), certificates: [], pendingMigrations: 0, now: NOW, ...extra });
  return Object.fromEntries(checks.map((c) => [c.id, c]));
}

const DNS = { 'dnsLess:isActive': false, 'dns:domain': 'example.invalid', 'core:url': 'https://core.example.invalid' };

describe('[ADSC] setup checks', function () {
  it('[ADSC1] dnsLess: the public address; plain HTTP is a warning, none is blocking', () => {
    assert.equal(run({ 'dnsLess:isActive': true, 'dnsLess:publicUrl': 'https://pryv.example.com/' }).topology.status, 'ok');
    assert.equal(run({ 'dnsLess:isActive': true, 'dnsLess:publicUrl': 'http://10.0.0.1:3000' }).topology.status, 'warn');
    assert.equal(run({ 'dnsLess:isActive': true, 'dnsLess:publicUrl': null }).topology.status, 'blocking');
    assert.equal(run({ 'dnsLess:isActive': true, 'dnsLess:publicUrl': 'https://pryv.example.com/' }).dns, undefined, 'no DNS check in dnsLess');
  });

  it('[ADSC2] DNS topology with the embedded DNS: no answer address is blocking; the delegation and a non-53 port are named', () => {
    const blocked = run({ ...DNS, 'dns:active': true, 'dns:publicIp': null, 'core:ip': null });
    assert.equal(blocked.dns.status, 'blocking');
    const ok = run({ ...DNS, 'dns:active': true, 'dns:publicIp': '203.0.113.7', 'dns:port': 5353 });
    assert.equal(ok.dns.status, 'info');
    assert.match(ok.dns.detail, /NS records/);
    assert.match(ok.dns.detail, /203\.0\.113\.7/);
    assert.equal(ok['dns-port'].status, 'warn');
    assert.equal(run({ ...DNS, 'dns:active': true, 'dns:publicIp': '203.0.113.7', 'dns:port': 53 })['dns-port'], undefined);
  });

  it('[ADSIP] DNS topology with the embedded DNS: core.ip alone does not replace dns.publicIp (the boot needs it)', () => {
    const coreIpOnly = run({ ...DNS, 'dns:active': true, 'dns:publicIp': null, 'core:ip': '203.0.113.8' });
    assert.equal(coreIpOnly.dns.status, 'blocking');
    assert.match(coreIpOnly.dns.detail, /dns\.publicIp/);
  });

  it('[ADSC3] certificates: the challenge named, a missing storage key blocking, none issued yet a warning', () => {
    const le = { ...DNS, 'dns:active': true, 'dns:publicIp': '203.0.113.7', 'letsEncrypt:enabled': true, 'letsEncrypt:atRestKey': 'a-key' };
    const none = run(le);
    assert.equal(none.certificates.status, 'warn');
    assert.match(none.certificates.detail, /DNS-01/);
    assert.equal(none['certificates-key'], undefined);
    assert.equal(run({ ...le, 'letsEncrypt:atRestKey': 'REPLACE ME' })['certificates-key'].status, 'blocking');
    const issued = run(le, { certificates: [{ hostname: '*.example.invalid', expiresAt: NOW + 60 * 86400000 }] });
    assert.equal(issued.certificates.status, 'ok');
    const http01 = run({ 'dnsLess:isActive': true, 'dnsLess:publicUrl': 'https://pryv.example.com/', 'letsEncrypt:enabled': true, 'letsEncrypt:atRestKey': 'k' });
    assert.match(http01.certificates.detail, /HTTP-01/);
    assert.equal(run({}).certificates.status, 'info', 'letsEncrypt off');
  });

  it('[SCSD1] a core started on its boot cache while the platform store did not answer: the key-root check is blocking until its key root is checked', () => {
    const since = Date.parse('2026-12-23T10:00:00Z');
    const checks = setupChecks({ config: config({ 'auth:keyRoot': 'scsd1-a-key-root-of-thirty-two-chars-or-more' }), certificates: [], pendingMigrations: 0, storeDownStartSince: since, now: NOW });
    const keyRoot = checks.find((c) => c.id === 'key-root');
    assert.equal(keyRoot.status, 'blocking');
    assert.match(keyRoot.detail, /started on its boot cache while the platform store did not answer \(2026-12-23T10:00:00\.000Z\)/);
    const checked = setupChecks({ config: config({ 'auth:keyRoot': 'scsd1-a-key-root-of-thirty-two-chars-or-more' }), certificates: [], pendingMigrations: 0, storeDownStartSince: null, now: NOW });
    assert.notEqual(checked.find((c) => c.id === 'key-root')?.status, 'blocking');
  });

  it('[ADSC4] migrations pending or unreadable are warnings; no secret value appears', () => {
    assert.equal(run({}, { pendingMigrations: 2 }).migrations.status, 'warn');
    assert.equal(run({}, { pendingMigrations: null }).migrations.status, 'warn');
    assert.equal(run({}).migrations.status, 'ok');
    const secret = 'an-admin-key-value-1234567890';
    const all = JSON.stringify(setupChecks({ config: config({ 'auth:adminAccessKey': secret, 'letsEncrypt:enabled': true, 'letsEncrypt:atRestKey': secret, ...DNS }), certificates: null, pendingMigrations: 0, now: NOW }));
    assert.ok(!all.includes(secret));
  });

  it('[ADCC1] cluster credentials: an rqlite platform database without a password is a warning; with one, ok; none with the PostgreSQL platform engine', () => {
    const password = 'an-rqlite-password-value-0123456789';
    const unset = run({ 'storages:platform:engine': 'rqlite', 'storages:engines:rqlite:auth': null });
    assert.equal(unset['cluster-credentials'].status, 'warn');
    assert.match(unset['cluster-credentials'].detail, /storages\.engines\.rqlite\.auth\.password is not set/);
    const set = run({ 'storages:platform:engine': 'rqlite', 'storages:engines:rqlite:auth': { password } });
    assert.equal(set['cluster-credentials'].status, 'ok');
    assert.ok(!JSON.stringify(set).includes(password), 'no secret value');
    assert.equal(run({ 'storages:platform:engine': 'postgresql', 'storages:engines:rqlite:auth': null })['cluster-credentials'], undefined);
    // A shape the boot refuses is not reported here.
    assert.equal(run({ 'storages:platform:engine': 'rqlite', 'storages:engines:rqlite:auth': 'a-string' })['cluster-credentials'], undefined);
  });

  it('[ADCC2] cluster credentials: a multi-core node still sending the admin key to other cores is a warning; signed calls or a single core are not', () => {
    const auth = { 'storages:platform:engine': 'rqlite', 'storages:engines:rqlite:auth': { password: 'an-rqlite-password-value-0123456789' } };
    const multi = run({ ...auth, 'core:isSingleCore': false, 'cluster:peerAuth': 'adminKey' });
    assert.equal(multi['cluster-credentials'].status, 'warn');
    assert.match(multi['cluster-credentials'].detail, /core-to-core calls authenticate with the admin key/);
    const signed = run({ ...auth, 'core:isSingleCore': false, 'cluster:peerAuth': 'signed-only', 'cluster:peerKey': 'a-peer-key-value-0123456789abcdef' });
    assert.equal(signed['cluster-credentials'].status, 'ok');
    assert.match(signed['cluster-credentials'].detail, /signed/);
    assert.equal(run({ ...auth, 'core:isSingleCore': true, 'cluster:peerAuth': 'adminKey' })['cluster-credentials'].status, 'ok');
    // Both gaps in one warning.
    const both = run({ 'storages:platform:engine': 'rqlite', 'storages:engines:rqlite:auth': null, 'core:isSingleCore': false });
    assert.match(both['cluster-credentials'].detail, /rqlite\.auth\.password is not set.*core-to-core calls/);
  });

  it('[ADSIG] sign-in pages: the sign-in page or the consent page unset is a warning naming each, the account app alone is info, all set is ok', () => {
    const pages = { 'access:defaultAuthUrl': 'https://account.example.com/auth', 'oauth:consentUrl': 'https://account.example.com/oauth2-authorize', 'service:account': 'https://account.example.com' };
    const none = run({ 'access:defaultAuthUrl': null, 'oauth:consentUrl': '', 'service:account': null })['sign-in-pages'];
    assert.equal(none.status, 'warn');
    for (const key of ['access.defaultAuthUrl', 'oauth.consentUrl', 'service.account']) assert.match(none.detail, new RegExp(key.replace(/\./g, '\\.') + ' is not set'));
    assert.match(none.detail, /Platform configuration, Sign-in pages and apps/);
    assert.equal(run({ ...pages, 'oauth:consentUrl': '' })['sign-in-pages'].status, 'warn');
    const accountOnly = run({ ...pages, 'service:account': 'REPLACE ME' })['sign-in-pages'];
    assert.equal(accountOnly.status, 'info');
    assert.doesNotMatch(accountOnly.detail, /defaultAuthUrl is not set/);
    assert.equal(run(pages)['sign-in-pages'].status, 'ok');
    // An empty consent page also keeps OAuth authorization off: info while no OAuth app is registered.
    const noConsent = { ...pages, 'oauth:consentUrl': '' };
    assert.match(run(noConsent)['sign-in-pages'].detail, /leave it empty only to keep OAuth authorization off/);
    const unused = run(noConsent, { oauthClients: 0 })['sign-in-pages'];
    assert.equal(unused.status, 'info');
    assert.match(unused.detail, /the OAuth authorization flow is off \(no OAuth app is registered yet; leave it empty to keep it off\)/);
    assert.equal(run(noConsent, { oauthClients: 2 })['sign-in-pages'].status, 'warn');
    assert.equal(run(noConsent, { oauthClients: null })['sign-in-pages'].status, 'warn', 'not readable: as before');
    assert.equal(run({ ...noConsent, 'oauth:clientMetadataDocuments:mode': 'any' }, { oauthClients: 0 })['sign-in-pages'].status, 'warn', 'clients come from metadata documents');
  });

  it('[ADSIP] the portal check is ok when a portal is configured, info otherwise', () => {
    assert.equal(run({ 'portal:site': null, 'portal:url': null }).portal.status, 'info');
    const withSite = run({
      'portal:site': 'admin',
      hostedSites: { admin: { proxy: 'https://pryv.github.io/app-web-platform-portal/0.18.0/' } },
      'dnsLess:isActive': true,
      'dnsLess:publicUrl': 'https://core.example.invalid'
    }).portal;
    assert.equal(withSite.status, 'ok', withSite.detail);
    assert.match(withSite.detail, /Configured at https:\/\/core\.example\.invalid\/admin\//);
    assert.equal(run({ 'portal:site': null, 'portal:url': 'https://portal.example.invalid/' }).portal.status, 'ok');
  });
});
