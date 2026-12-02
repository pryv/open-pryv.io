/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

const { createConfig } = require('../../.mocharc.js');

module.exports = createConfig({
  // The retry queue's credential seal, as a core sets it at start; a
  // counterparty verifier standing for the one a core wires.
  require: ['test/_seal.js', 'test/_verifier.js'],
  timeout: 30000,
  slow: 100
});
