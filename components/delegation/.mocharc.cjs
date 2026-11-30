/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

const { createConfig } = require('../../.mocharc.js');

module.exports = createConfig({
  // The seal of the records' credentials, as a core sets it at start.
  require: 'test/_seal.js',
  timeout: 30000,
  slow: 100
});
