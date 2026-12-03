/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const assert = require('node:assert/strict');
const { createValidator } = require('../src/jsonValidator.ts');

describe('[JSVP] jsonValidator error parameters', function () {
  const cases = [
    ['multipleOf', { type: 'number', multipleOf: 5 }, 7, 'MULTIPLE_OF', [5]],
    ['minimum', { type: 'number', minimum: 5 }, 4, 'MINIMUM', [5]],
    ['maximum', { type: 'number', maximum: 5 }, 6, 'MAXIMUM', [5]],
    ['minLength', { type: 'string', minLength: 2 }, 'a', 'MIN_LENGTH', [2]],
    ['maxItems', { type: 'array', maxItems: 1 }, [1, 2], 'ARRAY_LENGTH_LONG', [1]],
    ['pattern', { type: 'string', pattern: '^a' }, 'b', 'PATTERN', ['^a']],
    ['enum', { enum: ['a', 'b'] }, 'c', 'ENUM_MISMATCH', [['a', 'b']]]
  ];
  for (const [i, [keyword, schema, data, code, params]] of cases.entries()) {
    it(`[JSVP${i + 1}] a ${keyword} error names the limit of the schema`, () => {
      const validator = createValidator();
      assert.equal(validator.validate(data, schema), false);
      const errors = validator.getLastErrors();
      assert.equal(errors.length, 1);
      assert.equal(errors[0].code, code);
      assert.deepEqual(errors[0].params, params);
    });
  }
});
