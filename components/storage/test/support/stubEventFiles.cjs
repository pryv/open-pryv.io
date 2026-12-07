/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// An EventFiles engine for `eventFiles.engine.modulePath` whose `init` is
// driven by the test through `globalThis.__stubEventFilesInit`.
const { createEventFiles } = require('storages/interfaces/fileStorage/EventFiles.ts');

module.exports = function StubEventFiles () {
  const instance = createEventFiles({
    async init () {
      await globalThis.__stubEventFilesInit(instance);
      instance.initialized = true;
    }
  });
  instance.initialized = false;
  return instance;
};
