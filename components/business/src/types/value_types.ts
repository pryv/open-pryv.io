/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const errors = require('./errors.ts');
// A value of type 'number'.
//

class NumberType {
  coerce (value: unknown): number {
    switch (typeof value) {
      case 'string':
        return this.coerceString(value);
      case 'number':
        return this.finite(value);
    }
    throw new errors.InputTypeError(`Unknown outer type (${typeof value}).`);
  }

  coerceString (str: string): number {
    // Decimal notation, signed: a negative value given as text is a number too.
    const reNumber = /^-?\d+(\.\d+)?$/;
    if (!reNumber.test(str)) {
      throw new errors.InputTypeError(`Doesn't look like a valid number: '${str}'.`);
    }
    return this.finite(Number.parseFloat(str));
  }

  // Engines cannot store an infinite number (JSON `1e400` parses to Infinity).
  finite (value: number): number {
    if (!Number.isFinite(value)) {
      throw new errors.InputTypeError(`Not a finite number: '${value}'.`);
    }
    return value;
  }
}

class BooleanType {
  coerce (value: unknown): boolean {
    if (value === true) { return true; }
    if (value === false) { return false; }
    if (value === 'true') { return true; }
    if (value === 'false') { return false; }
    throw new errors.InputTypeError(`Doesn't look like a valid boolean: '${String(value)}'.`);
  }
}

class StringType {
  coerce (value: unknown): string {
    return '' + value;
  }
}

class NullType {
  coerce (): null {
    return null;
  }
}

type ValueType = NumberType | StringType | NullType | BooleanType;

function produceInner (type: string): ValueType {
  switch (type) {
    case 'number':
      return new NumberType();
    case 'string':
      return new StringType();
    case 'null':
      return new NullType();
    case 'boolean':
      return new BooleanType();
  }
  throw new Error(`Unknown inner type: '${type}'.`);
}
export default produceInner;
export { produceInner };
