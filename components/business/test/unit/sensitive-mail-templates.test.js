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

const { sensitiveMailTypes, templateLinkHosts, mailTemplateRules } = require('../../src/emails/sensitiveTemplates.ts');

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
});
