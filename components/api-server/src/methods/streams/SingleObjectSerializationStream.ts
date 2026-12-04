/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Transform = require('stream').Transform;

/**
 * Stream that serializes each object it receives as the JSON property `"<objectName>": <object>, `
 * (a fragment of the response object); fed a single object.
 */
class SingleObjectSerializationStream extends Transform {
  name: string;
  constructor (objectName: string) {
    super({ writableObjectMode: true });
    this.name = objectName;
  }

  _transform = function (this: SingleObjectSerializationStream, item: unknown, encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.push('"' + this.name + '": ' + JSON.stringify(item) + ', ');
    callback();
  };

  _flush = function (callback: (error?: Error | null) => void) {
    callback();
  };
}
export default SingleObjectSerializationStream;
export { SingleObjectSerializationStream };
