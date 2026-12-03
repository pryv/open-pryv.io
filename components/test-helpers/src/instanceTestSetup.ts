/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Helper functions for serializing/deserializing setup instructions for tests.
 */
export { set, clear, execute };

const logger = require('@pryv/boiler').getLogger('instance-test-setup');

/**
 * Serializes `setup` into the settings of the server to start.
 *
 * @param setup Its `execute` property must be a `function` expression (not an arrow,
 *   async or shorthand method, which are not restored) and self-contained (no
 *   reference to outside scope, except for module dependencies, e.g. a mocking lib,
 *   which must then be declared in the current module's package).
 *   Possible context must be passed via property `context`, to which a
 *   `testNotifier` property is added at execution time, to pass messages back to
 *   the test process.
 */
function set (settings: any, setup: any) {
  if (!settings || !setup) {
    throw new Error('Expected config and setup object arguments');
  }
  settings.instanceTestSetup = stringify(setup);
}

function clear (settings: any) {
  delete settings.instanceTestSetup;
}

/**
 * Runs a serialized setup, in the server process.
 * @throws Any error encountered deserializing or calling the setup function
 */
function execute (testSetup: any, testNotifier: any) {
  const obj = parse(testSetup);
  if (obj.context != null) {
    // inject test notifier to allow passing data back to test process via IPC
    obj.context.testNotifier = testNotifier;
  }
  try {
    const result = obj.execute();
    logger.debug('executeResult', result);
  } catch (error) {
    logger.error('executeResult Error', error);
    throw error;
  }
}

function stringify (obj: any) {
  return JSON.stringify(obj, function (key, value) {
    // stringify functions with their source, converting CRLF.
    //
    // NOTE If you strip CRLF here, any comment in the serialized function will
    // comment out the rest of the line.
    //
    return typeof value === 'function'
      ? value.toString().replace(/\r?\n|\n/g, '\n')
      : value;
  });
}

function parse (str: any) {
  try {
    return JSON.parse(str, function (key, value) {
      logger.debug('eval', value);
      if (typeof value !== 'string') {
        return value;
      }
      // eslint-disable-next-line no-eval
      const evalValue = value.substring(0, 8) === 'function' ? eval('(' + value + ')') : value;
      logger.debug('evalValue', value);
      return evalValue;
    });
  } catch (e) {
    logger.debug('Failed parsing string:', str);
    throw e;
  }
}
