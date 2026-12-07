/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Unit test for type repository

require('test-helpers/src/api-server-tests-config.ts');
const assert = require('node:assert');
const path = require('node:path');
const { TypeRepository, getEventTypesLoadState, _resetEventTypesLoadStateForTests } = require('../../src/types.ts');

// The published list, fetched over the internet. Only exercised when
// explicitly asked for (see [WMDW] below).
const LIVE_SOURCE_URL = 'https://pryv.github.io/event-types/flat.json';
// The vendored snapshot of that same document — same shape, no network.
const VENDORED_SOURCE_URL = 'file://' +
  path.resolve(import.meta.dirname, '../../../../test/event-types-flat.json');

describe('[TYPR] business.types.TypeRepository', function () {
  let repository;
  beforeEach(() => {
    repository = new TypeRepository();
  });
  describe('[TY01] type list update', function () {
    it('[WMDW] updates from the vendored event-types snapshot', async function () {
      // Reads the snapshot from disk rather than fetching the published
      // list: a unit suite must not depend on the network. This used to
      // hit the live URL and timed out whenever it was slow or down,
      // failing a run for reasons unrelated to the code under test.
      // The live document is covered by [WMDL] below.
      await repository.tryUpdate(VENDORED_SOURCE_URL);
      assert.strictEqual(repository.isKnown('mass/kg'), true);
    });
    it('[WMDL] updates from the live published list (opt-in: TEST_LIVE_EVENT_TYPES=1)', async function () {
      // Opt-in on purpose — it reaches the internet, so it can fail for
      // reasons that have nothing to do with this repository. Run it when
      // you want to check the published document itself.
      if (process.env.TEST_LIVE_EVENT_TYPES !== '1') return this.skip();
      this.timeout(30000);
      await repository.tryUpdate(LIVE_SOURCE_URL);
      assert.strictEqual(repository.isKnown('mass/kg'), true);
    });
    describe('[TYIS] invalid type schemas are named in the log', function () {
      // A type whose own schema is malformed loads silently and every event of
      // it is refused; the repository must say so. Loggers are created per call,
      // so the warn method is intercepted on their shared prototype.
      const fs = require('node:fs');
      const os = require('node:os');
      let warnings, loggerProto, originalWarn, catalogueDir;
      beforeEach(function () {
        warnings = [];
        loggerProto = Object.getPrototypeOf(require('@pryv/boiler').getLogger('event-types'));
        originalWarn = loggerProto.warn;
        loggerProto.warn = function (msg) { warnings.push(String(msg)); };
        catalogueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyis-'));
      });
      afterEach(function () {
        loggerProto.warn = originalWarn;
        fs.rmSync(catalogueDir, { recursive: true, force: true });
      });

      it('[TYIS1] a downloaded catalogue with a malformed type schema warns naming that type', async function () {
        const file = path.join(catalogueDir, 'catalogue.json');
        fs.writeFileSync(file, JSON.stringify({
          version: '0.0.0',
          types: {
            'tyis/broken': { type: 'object', additionalProperties: 'true' },
            'tyis/fine': { type: 'number' }
          }
        }));
        await repository.tryUpdate('file://' + file);
        const mine = warnings.filter((w) => w.includes('tyis/'));
        assert.strictEqual(mine.length, 1, JSON.stringify(warnings));
        assert.match(mine[0], /"tyis\/broken"/);
      });

      it('[TYIS2] the vendored catalogue produces no such warning', async function () {
        await repository.tryUpdate(VENDORED_SOURCE_URL);
        // `tyis/` types left by the other tests of this block are process-wide.
        assert.deepStrictEqual(warnings.filter((w) => w.includes('has an invalid schema') && !w.includes('tyis/')), []);
      });

      function writeCatalogue (name, types) {
        const file = path.join(catalogueDir, name);
        fs.writeFileSync(file, JSON.stringify({ version: '0.0.0', types }));
        return 'file://' + file;
      }

      it('[TYIS3] entries ajv cannot even check are named and the catalogue still loads', async function () {
        await repository.tryUpdate(writeCatalogue('odd.json', {
          'tyis/null-entry': null,
          'tyis/other-draft': { $schema: 'http://json-schema.org/draft-07/schema#', type: 'number' },
          'tyis/loaded': { type: 'number' }
        }));
        assert.ok(warnings.some((w) => w.includes('"tyis/null-entry"')), JSON.stringify(warnings));
        assert.ok(warnings.some((w) => w.includes('"tyis/other-draft"')), JSON.stringify(warnings));
        assert.strictEqual(repository.isKnown('tyis/loaded'), true, 'the rest of the catalogue must still be applied');
      });

      it('[TYIS4] a downloaded entry replaces the current one whole, and unpublished entries are kept', async function () {
        await repository.tryUpdate(writeCatalogue('first.json', {
          'tyis/repaired': { type: 'object', properties: { a: { type: 'number' }, required: ['a'] } },
          'tyis/legacy': { type: 'number' }
        }));
        // The repaired schema no longer carries the misplaced `required`: a deep
        // merge would keep it and the schema would stay uncompilable.
        await repository.tryUpdate(writeCatalogue('second.json', {
          'tyis/repaired': { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] }
        }));
        await repository.validate({ type: 'tyis/repaired', content: { a: 1 } });
        await assert.rejects(repository.validate({ type: 'tyis/repaired', content: {} }));
        assert.strictEqual(repository.isKnown('tyis/legacy'), true, 'an entry the download does not carry is kept');
      });

      it('[TYIS5] a schema that only fails when compiled is named once, on use', async function () {
        await repository.tryUpdate(writeCatalogue('regex.json', {
          'tyis/bad-regex': { type: 'string', pattern: '(' }
        }));
        const before = warnings.filter((w) => w.includes('"tyis/bad-regex"')).length;
        assert.strictEqual(before, 0, 'the meta-schema check cannot see an invalid regex');
        await assert.rejects(repository.validate({ type: 'tyis/bad-regex', content: 'x' }));
        await assert.rejects(repository.validate({ type: 'tyis/bad-regex', content: 'y' }));
        assert.strictEqual(warnings.filter((w) => w.includes('"tyis/bad-regex"')).length, 1);
      });
    });
    it('[6VL6] should fail gracefully', async function () {
      try {
        await repository.tryUpdate('bahbahblacksheep');
      } catch (err) {
        assert.match(err.message, /Could not update event types/);
      }
    });
  });
  describe('[TYLS] dictionary load state (degraded / recovery)', function () {
    beforeEach(() => _resetEventTypesLoadStateForTests());
    after(() => _resetEventTypesLoadStateForTests());
    it('[LS01] starts degraded, on the embedded version, before any fetch', function () {
      const state = getEventTypesLoadState();
      assert.strictEqual(state.degraded, true);
      assert.strictEqual(state.everSucceeded, false);
      assert.strictEqual(repository.isDegraded(), true);
      assert.strictEqual(state.source, null);
      assert.strictEqual(state.lastSuccessAt, null);
      // The embedded dictionary carries a version, and it is what is in effect.
      assert.strictEqual(typeof state.embeddedVersion, 'string');
      assert.strictEqual(state.version, state.embeddedVersion);
    });
    it('[LS02] a failed fetch keeps it degraded and records the error', async function () {
      try { await repository.tryUpdate('bahbahblacksheep'); } catch (_e) { /* expected */ }
      const state = repository.getLoadState();
      assert.strictEqual(state.degraded, true);
      assert.strictEqual(state.everSucceeded, false);
      assert.strictEqual(repository.isDegraded(), true);
      assert.strictEqual(typeof state.lastAttemptAt, 'number');
      assert.match(state.lastError, /Could not update event types/);
    });
    it('[LS03] a successful fetch clears degraded and records source/version', async function () {
      await repository.tryUpdate(VENDORED_SOURCE_URL);
      const state = repository.getLoadState();
      assert.strictEqual(state.degraded, false);
      assert.strictEqual(state.everSucceeded, true);
      assert.strictEqual(repository.isDegraded(), false);
      assert.strictEqual(state.source, VENDORED_SOURCE_URL);
      assert.strictEqual(typeof state.lastSuccessAt, 'number');
      assert.strictEqual(state.lastError, null);
    });
    it('[LS04] recovery after a failure: degraded clears once a fetch succeeds', async function () {
      try { await repository.tryUpdate('bahbahblacksheep'); } catch (_e) { /* expected */ }
      assert.strictEqual(repository.isDegraded(), true);
      await repository.tryUpdate(VENDORED_SOURCE_URL);
      assert.strictEqual(repository.isDegraded(), false);
      assert.strictEqual(repository.getLoadState().lastError, null);
    });
  });
  describe('[TY02] basic types like mass/kg', function () {
    it('[EEWV] should be known', function () {
      assert.strictEqual(repository.isKnown('mass/kg'), true);
    });
    it('[J0CJ] should return a type instance allowing conversion', function () {
      const eventType = repository.lookup('mass/kg');
      assert.deepStrictEqual(eventType.requiredFields(), ['value']);
      assert.deepStrictEqual(eventType.optionalFields(), []);
      assert.deepStrictEqual(eventType.fields(), ['value']);
      const fieldType = eventType.forField('value');
      assert.strictEqual(fieldType.coerce('1234'), 1234);
      assert.strictEqual(fieldType.coerce(1234), 1234);
    });
    it('[TYNG] coerces a negative number given as text, refuses other text', function () {
      const fieldType = repository.lookup('temperature/c').forField('value');
      assert.strictEqual(fieldType.coerce('-3.5'), -3.5);
      assert.strictEqual(fieldType.coerce('-12'), -12);
      assert.strictEqual(fieldType.coerce('-0'), -0);
      for (const text of ['--3', '-', '3-', '- 3', '-.5', 'abc']) {
        assert.throws(() => fieldType.coerce(text), Error, text);
      }
    });
    it('[8WI1] should throw when conversion fails', function () {
      const eventType = repository.lookup('mass/kg');
      const fieldType = eventType.forField('value');
      assert.throws(() => fieldType.coerce({}), Error);
    });
    it('[WKCS] should coerce to number during validation', function () {
      const eventType = repository.lookup('mass/kg');
      const validator = repository.validator();
      return eventType
        .callValidator(validator, '123')
        .then((val) => assert.strictEqual(val, 123));
    });
  });
  describe('[TY03] boolean type boolean/bool', function () {
    it('[E2Y1] should be known', function () {
      assert.strictEqual(repository.isKnown('boolean/bool'), true);
    });
    it('[8FHU] should return a type instance allowing conversion', function () {
      const eventType = repository.lookup('boolean/bool');
      assert.deepStrictEqual(eventType.requiredFields(), ['value']);
      assert.deepStrictEqual(eventType.optionalFields(), []);
      assert.deepStrictEqual(eventType.fields(), ['value']);
      const fieldType = eventType.forField('value');
      assert.strictEqual(fieldType.coerce('true'), true);
      assert.strictEqual(fieldType.coerce(true), true);
      assert.strictEqual(fieldType.coerce('false'), false);
      assert.strictEqual(fieldType.coerce(false), false);
    });
    it('[8U3U] should coerce to boolean during validation', function () {
      const eventType = repository.lookup('boolean/bool');
      const validator = repository.validator();
      return eventType
        .callValidator(validator, 'true')
        .then((val) => assert.strictEqual(val, true));
    });
  });
  describe('[TY04] complex types like position/wgs84', function () {
    it('[05LA] should be known', function () {
      assert.strictEqual(repository.isKnown('position/wgs84'), true);
    });
    it('[0QZ3] should return a complex type instance', function () {
      const eventType = repository.lookup('position/wgs84');
      assert.deepStrictEqual(eventType.requiredFields(), ['latitude', 'longitude']);
      assert.deepStrictEqual(eventType.optionalFields(), [
        'altitude',
        'horizontalAccuracy',
        'verticalAccuracy',
        'speed',
        'bearing'
      ]);
      assert.deepStrictEqual(eventType.fields(), [
        'latitude',
        'longitude',
        'altitude',
        'horizontalAccuracy',
        'verticalAccuracy',
        'speed',
        'bearing'
      ]);
    });
  });
  describe('[TY05] complex types on several levels like message/facebook', () => {
    let type;
    beforeEach(() => {
      type = repository.lookup('message/facebook');
    });
    it('[D0GT] should return the correct value type for all fields', () => {
      assert.strictEqual(type.forField('id').coerce('123'), '123');
    });
    it('[3BC9] should return the correct value type for optional fields', () => {
      assert.strictEqual(type.forField('source').coerce('123'), '123');
    });
    it('[IVPF] should resolve nested fields', () => {
      const inner = type.forField('from.name');
      assert.strictEqual(inner.coerce('123'), '123');
    });
    it('[5PMM] does NOT handle requiredFields fully yet: only surface requirements are returned', () => {
      assert.deepStrictEqual(type.requiredFields(), ['id', 'message']);
    });
  });
  describe('[TY06] placeholder types like picture/attached', () => {
    it('[78HI] should be known', function () {
      assert.strictEqual(repository.isKnown('picture/attached'), true);
    });
    it('[85BQ] should return a type instance allowing conversion', function () {
      const eventType = repository.lookup('picture/attached');
      assert.deepStrictEqual(eventType.requiredFields(), ['value']);
      assert.deepStrictEqual(eventType.optionalFields(), []);
      assert.deepStrictEqual(eventType.fields(), ['value']);
      // The type 'null' ignores content submitted to it and stores a 'null'
      // in the content field.
      const fieldType = eventType.forField('value');
      assert.strictEqual(fieldType.coerce('some value'), null);
      assert.strictEqual(fieldType.coerce(132136), null);
    });
  });
  describe('[TY07] series types like series:mass/kg', function () {
    it('[SQNQ] should be known', function () {
      assert.strictEqual(repository.isKnown('series:position/wgs84'), true);
      assert.strictEqual(repository.isKnown('series:mass/kg'), true);
    });
    it('[IR3B] should inform about fields correctly', function () {
      const eventType = repository.lookup('series:mass/kg');
      assert.deepStrictEqual(eventType.requiredFields(), ['deltaTime', 'value']);
      assert.deepStrictEqual(eventType.optionalFields(), []);
      assert.deepStrictEqual(eventType.fields(), ['deltaTime', 'value']);
    });
  });
  describe('[TY08] validate()', function () {
    it("[VK9J] should accept an array as a known type's event content", async () => {
      await repository.tryUpdate('file://test/fixtures/event-types.json');
      const event = { content: [1, 2, 3], type: 'pryv-test/array-num' };
      repository.validate(event);
    });
  });
});
describe('[TYPV] business.types.TypeValidator', function () {
  let repository;
  beforeEach(() => {
    repository = new TypeRepository();
  });
  it('[AE3Q] should be produced via a type repository', function () {
    const validator = repository.validator();
    assert.strictEqual(validator.constructor.name, 'TypeValidator');
  });
  it('[JT1F] should validate simple types', function () {
    const validator = repository.validator();
    const schema = { type: 'number' };
    return validator.validateWithSchema(1234, schema);
  });
  it('[QIVH] should validate complex types', function () {
    const validator = repository.validator();
    const schema = {
      type: 'object',
      properties: {
        a: { type: 'number' },
        b: { type: 'string' }
      }
    };
    const value = {
      a: 1234,
      b: 'string'
    };
    return validator.validateWithSchema(value, schema);
  });
});
