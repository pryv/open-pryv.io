/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { sensitiveMailTypes, templateLinkHosts, mailTemplateRules, linkHostEntryProblem, templateLinkHostsProblems, enabledMailTemplates } = require('../../src/emails/sensitiveTemplates.ts');

const { SCHEMA, configPath } = require('../../src/platformConfig/index.ts');

const configOf = (values) => ({ get: (key) => values[key] });

describe('[MTRU] what the configuration says about mail templates', () => {
  it('[MTRA] the types that carry a secret: the defaults and the configured names', () => {
    const defaults = ['account-transfer-claim', 'account-transfer-named', 'email-challenge', 'reset-password', 'verify-email', 'welcome-email'];
    assert.deepStrictEqual([...sensitiveMailTypes(configOf({}))].sort(), defaults);
    const types = sensitiveMailTypes(configOf({ 'services:email:resetPasswordTemplate': 'my-reset', 'services:email:mfaChangeTemplate': 'my-mfa' }));
    assert.ok(types.has('my-reset') && types.has('reset-password'));
    assert.ok(!types.has('my-mfa') && !types.has('mfa-change'));
  });

  it('[MTRB] the hosts a secret template may link to come from owner-only keys and files, never from keys of an operator', () => {
    const hosts = templateLinkHosts(configOf({
      'auth:passwordResetPageURL': 'https://Reset.example.com/page?x=1',
      'auth:emailVerificationPageURL': 'https://verify.example.com/',
      'service:account': 'https://account.example.com:8443/app/',
      'portal:url': 'https://admin.example.com/',
      'dnsLess:publicUrl': 'https://core.example.com/',
      'dns:domain': 'Pryv.example',
      'service:home': 'https://home.other.example/',
      'service:support': 'https://support.other.example/',
      'service:terms': 'https://terms.other.example/',
      'services:email:templateLinkHosts': ['CDN.brand.example', '.wide.example', 'https://url.example', 42, '']
    }));
    assert.deepStrictEqual(hosts.sort(), ['.pryv.example', 'account.example.com', 'admin.example.com', 'cdn.brand.example',
      'core.example.com', 'reset.example.com', 'verify.example.com']);
    assert.deepStrictEqual(templateLinkHosts(configOf({ 'service:account': 'REPLACE ME', 'services:email:templateLinkHosts': 'x.example' })), []);
  });

  it('[MTRH] a page address whose host is not a host name gives no entry (a `*` in it is never a wildcard)', () => {
    const hosts = templateLinkHosts(configOf({
      'service:account': 'https://*.com/x',
      'portal:url': 'https://*.example.com/',
      'auth:passwordResetPageURL': 'https://a_b.example.com/',
      'dnsLess:publicUrl': 'https://core.example.com/'
    }));
    assert.deepStrictEqual(hosts, ['core.example.com']);
  });

  it('[MTRG] services.email.templateLinkHosts: host names and one-label wildcards, never on a domain where others get names; every other entry refused', () => {
    const good = ['cdn.brand.example', 'CDN.Brand.example', 'localhost', '*.cdn.example', '*.Brand.example.com', '*.example.ch', 'pryv.github.io', '127.0.0.1', '*.v2.example'];
    const bad = ['*', '*.com', '*.co.uk', '*.com.au', '*.gouv.fr', '*.github.io', '*.GitHub.io', '*.herokuapp.com', '*.s3.amazonaws.com', '*.0.0.1', '*.168.1.1',
      '*.*.example.com', 'a.*.example.com', '*example.com', '.example.com', 'https://x.example', 'x.example:443', 'x.example/a', 'a..example', '', 42, null];
    for (const entry of good) assert.strictEqual(linkHostEntryProblem(entry), null, JSON.stringify(entry));
    for (const entry of bad) assert.notStrictEqual(linkHostEntryProblem(entry), null, JSON.stringify(entry));
    const config = configOf({ 'services:email:templateLinkHosts': [...good, ...bad] });
    assert.deepStrictEqual(templateLinkHosts(config).sort(), ['*.brand.example.com', '*.cdn.example', '*.example.ch', '*.v2.example', '127.0.0.1', 'cdn.brand.example', 'localhost', 'pryv.github.io']);
    assert.strictEqual(templateLinkHostsProblems(config).length, bad.length);
    assert.match(templateLinkHostsProblems(config).join('\n'), /"\*\.com" is a wildcard on a domain where others get names/);
    assert.match(templateLinkHostsProblems(config).join('\n'), /"\*\.0\.0\.1" is a wildcard on a numeric label/);
    assert.deepStrictEqual(templateLinkHostsProblems(configOf({ 'services:email:templateLinkHosts': good })), []);
    assert.deepStrictEqual(templateLinkHostsProblems(configOf({})), []);
    assert.deepStrictEqual(templateLinkHostsProblems(configOf({ 'services:email:templateLinkHosts': 'x.example' })), ['services.email.templateLinkHosts must be a list of host names']);
  });

  it('[MTRC] a renamed type maps to its shipped name; a shared name keeps its own', () => {
    const rules = mailTemplateRules(configOf({
      'services:email:resetPasswordTemplate': 'my-reset',
      'services:email:verifyEmailTemplate': 'welcome-email',
      'services:email:welcomeTemplate': 'welcome-email',
      'services:email:mfaChangeTemplate': 'mfa-change',
      'services:email:defaultLang': 'fr'
    }));
    assert.strictEqual(rules.shippedTypes['my-reset'], 'reset-password');
    assert.strictEqual(rules.shippedTypes['welcome-email'], 'welcome-email');
    assert.strictEqual(rules.defaultLang, 'fr');
    assert.strictEqual(mailTemplateRules(configOf({})).defaultLang, 'en');
  });

  it('[MTRD] every template key of the default configuration is known, under its default name', () => {
    const yaml = fs.readFileSync(path.resolve(import.meta.dirname, '../../../../config/default-config.yml'), 'utf8');
    const keys = [...yaml.matchAll(/^ {4}([A-Za-z]+Template): ([a-z0-9-]+)$/gm)].map((m) => [m[1], m[2]]);
    assert.ok(keys.length >= 16, String(keys.length));
    const { shippedTypes } = mailTemplateRules(configOf(Object.fromEntries(keys.map(([key]) => ['services:email:' + key, 'x-' + key.toLowerCase()]))));
    for (const [key, name] of keys) assert.strictEqual(shippedTypes['x-' + key.toLowerCase()], name, key);
  });

  it('[MTRI] the mails switched on, each under the template name it is sent with, and the registration code while the gate is on', () => {
    const all = enabledMailTemplates(configOf({}));
    assert.strictEqual(all.length, 16, JSON.stringify(all));
    assert.ok(all.some((m) => m.label === 'auto-deletion reminder mail' && m.type === 'account-deletion-reminder'));
    assert.ok(!all.some((m) => m.type === 'email-challenge'), 'the registration gate is off');
    const some = enabledMailTemplates(configOf({
      'services:email:sendAccountDeletionReminder': false,
      'services:email:accountSuspendedTemplate': 'my-suspended',
      'services:email:emailChallengeTemplate': 'my-code',
      'account:emailVerification:requireAtRegistration': true
    }));
    assert.ok(!some.some((m) => m.type === 'account-deletion-reminder'), 'switched off');
    assert.ok(some.some((m) => m.label === 'auto-deletion suspension mail' && m.type === 'my-suspended'));
    assert.ok(some.some((m) => m.type === 'my-code' && /registration code/.test(m.label)));
    assert.deepStrictEqual(enabledMailTemplates(configOf({ 'services:email:enabled': false })), []);
  });

  it('[MTRE] every platform store key the rules read is owner-only with a second factor, and no other key changes them', () => {
    // Which keys the rules read: the template names, the language, the hosts.
    const read = new Set();
    const recorder = { get: (key) => { read.add(key); return undefined; } };
    mailTemplateRules(recorder);
    sensitiveMailTypes(recorder);
    assert.ok(read.size > 20, [...read].join(' '));
    const related = (a, b) => a === b || a.startsWith(b + ':') || b.startsWith(a + ':');
    const stored = Object.keys(SCHEMA).filter((key) => [...read].some((path) => related(configPath(key), path)));
    // The language in the store, if ever, is not such a decision.
    const { MAIL_TEMPLATE_KEYS } = require('business/src/platformConfig/schema.ts');
    assert.deepStrictEqual(stored.sort(), ['auth.emailVerificationPageURL', 'auth.passwordResetPageURL', 'portal.url', 'service.account',
      ...MAIL_TEMPLATE_KEYS.map((k) => 'services.email.' + k), 'services.email.templateLinkHosts'].sort());
    for (const key of stored) assert.ok(SCHEMA[key].ownerOnly === true && SCHEMA[key].stepUp === true, key);
    // A value in every other key of the store, whatever its form, adds no host.
    for (const value of ['https://evil.example/', 'evil.example', ['evil.example'], ['https://evil.example/']]) {
      const others = Object.keys(SCHEMA).filter((key) => !stored.includes(key));
      assert.ok(['service.home', 'service.support', 'service.terms'].every((key) => others.includes(key)));
      assert.deepStrictEqual(templateLinkHosts(configOf(Object.fromEntries(others.map((key) => [configPath(key), value])))), []);
    }
  });

  it('[MTRF] a mail setting the platform store would hold, which decides where a secret is sent, is owner-only with a second factor', () => {
    const decides = /^services\.email\.(method|url|key|templatesRootDir|templateLinkHosts|[A-Za-z]+Template|(smtp|from)(\..+)?)$/;
    for (const [key, def] of Object.entries(SCHEMA)) {
      if (decides.test(key)) assert.ok(def.ownerOnly === true && def.stepUp === true, key);
    }
  });
});
