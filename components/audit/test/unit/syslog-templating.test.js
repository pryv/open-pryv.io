/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');

require('test-helpers/src/api-server-tests-config.ts');
const { loadTemplates, logForEvent } = require('audit/src/syslog/templating.ts');

// The formats are process-wide: the configured ones are loaded again as they
// are (as the audit syslog does at init), the added keys are used by no other test.
describe('[SLTK] audit syslog formats', function () {
  before(async function () {
    const config = await require('@pryv/boiler').getConfig();
    loadTemplates(Object.assign({}, config.get('audit:syslog:formats'), {
      'sltk-probe': { template: 'probe {userid} {content.message}', level: 'warning' },
      'sltk-values': { template: '{userid}|{userid}|{content.zero}|{content.no}|{content.empty}|{content.missing}|{content.nested.missing}', level: 'info' }
    }));
  });

  it('[SLTK1] a record uses the format named by the part of its type after the family', function () {
    assert.deepStrictEqual(
      logForEvent('u1', { type: 'audit-log/sltk-probe', content: { message: 'hello' } }),
      { level: 'warning', message: 'probe u1 hello' });
    assert.deepStrictEqual(
      logForEvent('u1', { type: 'log/sltk-probe', content: { message: 'hello' } }),
      { level: 'warning', message: 'probe u1 hello' });
    // no format of its own: the configured `default` one
    const fallback = logForEvent('u1', { type: 'audit-log/sltk-none', createdBy: 'c1', streamIds: ['s1'], content: {} });
    assert.strictEqual(fallback.level, 'notice');
    assert.ok(fallback.message.startsWith('u1 audit-log/sltk-none createdBy:c1'), fallback.message);
  });

  it('[SLTK2] every {userid} is replaced, falsy values are printed, a missing value keeps its placeholder', function () {
    const { message } = logForEvent('u2', { type: 'audit-log/sltk-values', content: { zero: 0, no: false, empty: '' } });
    assert.strictEqual(message, 'u2|u2|0|false||{content.missing}|{content.nested.missing}');
  });
});
