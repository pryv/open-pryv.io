/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Readable = require('stream').Readable;
const inherits = require('util').inherits;

export default Source;

/**
 * Readable object-mode stream emitting the items of the given array, one by
 * one (from a deep copy: the array itself is left as is).
 *
 * @param {Array} array
 * @constructor
 */
function Source (array) {
  Readable.call(this, { objectMode: true });
  this.array = structuredClone(array); // shift changes in place
}

inherits(Source, Readable);

Source.prototype._read = function () {
  if (!this.array || this.array.length === 0) {
    this.push(null);
  } else {
    const reading = this.array.shift();
    this.push(reading);
  }
};
