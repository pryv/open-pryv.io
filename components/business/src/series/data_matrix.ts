/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('assert');
const { error } = require('./errors.ts');
// 'series' layer depends on the 'types' layer.
const Row = require('./row.ts').default;
type Element = string | number | null;
type RawRow = Element[];
type EpochTime = number;
type DataExtent = {
  from: EpochTime;
  to: EpochTime;
};
type SeriesRowType = {
  validateColumns (fields: string[]): boolean;
  validateAllRows (points: RawRow[], fields: string[]): boolean;
  isOptionalField (name: string): boolean;
  forField (name: string): { coerce (cell: Element): Element };
};
type FlatJSON = {
  format?: string;
  fields?: unknown;
  points?: unknown;
  [k: string]: unknown;
};

/** Data in matrix form. Columns have names, rows have numbers, starting at 0.
 */
class DataMatrix {
  columns: string[];

  data: RawRow[];
  // number of rows in this data matrix

  length: number;
  // Parses a data matrix given a javascript object of the right form
  // ('flatJSON'), validating and coercing every cell with `type` (the
  // deltaTime column ends up in integer nanoseconds) and keeping one point
  // per deltaTime. Throws a ParseFailure if the object is not a valid
  // flatJSON structure for that type.
  //
  static parse (obj: unknown, type: SeriesRowType): DataMatrix {
    const out = this.empty();
    const parser = new Parser(out);
    parser.parse(obj, type);
    return out;
  }

  /** Constructs an empty matrix.
   * @static
   */
  static empty () {
    return new DataMatrix([], []);
  }

  /** Store data inside the data matrix. This replaces the
   * existing content of this matrix with the content you
   * give as parameter.
   *
   * NOTE data must be rectangular; it can contain as many
   *  rows as you want (outer array), but should always
   *  contain columns.length columns (inner array). This is
   *  not checked, but further operations will take place
   *  only on known columns.
   *
   * @param columns {Array<string>} column names to use for
   *  this matrix.
   * @param data {Array<Array<Element>>} the rows
   */
  constructor (columns: string[], data: RawRow[]) {
    this.columns = columns;
    this.data = data;
    this.length = data.length;
  }

  /** Updates the data attribute internally, keeping length === data.length.
   */
  setData (data: RawRow[]) {
    this.data = data;
    this.length = data.length;
  }

  /** Accesses the nth element of the array. If the index is out of bounds,
   * an error is thrown.
   */
  at (idx: number): RawRow {
    assert.ok(idx >= 0);
    assert.ok(idx < this.length);
    return this.data[idx];
  }

  // Returns the row at index `idx`.
  //
  atRow (idx: number): InstanceType<typeof Row> {
    const raw = this.at(idx);
    return new Row(raw, this.columns);
  }

  /** Iterates over each row of the data matrix.
   */
  eachRow (fn: (row: InstanceType<typeof Row>, idx: number) => void) {
    this.data.forEach((row: RawRow, idx: number) => {
      const rowObj = new Row(row, this.columns);
      fn(rowObj, idx);
    });
  }

  // Transforms this matrix in place by calling `fn` for each cell, replacing
  // its value with what fn returns.
  //
  transform (fn: (columnName: string, cellValue: Element) => Element) {
    for (const row of this.data) {
      row.forEach((cell: Element, idx: number) => (row[idx] = fn(this.columns[idx], cell)));
    }
  }

  // Returns `{ from, to }` for the dataset in this matrix: the earliest
  // (`from`) and the latest (`to`) deltaTime, in the unit the matrix holds
  // (nanoseconds after `parse`). No assumptions are made about the order of
  // the data. Throws if the matrix is empty, or if a deltaTime is not a
  // non-negative number.
  //
  minmax () {
    if (this.length <= 0) { throw new Error('Precondition error: matrix is empty.'); }
    // assert: length > 0 => at least one row is available
    const first = this.atRow(0).deltaTime();
    let [min, max] = [first, first];
    this.eachRow((row: InstanceType<typeof Row>) => {
      const deltaTime = row.deltaTime();
      min = Math.min(min, deltaTime);
      max = Math.max(max, deltaTime);
    });
    return {
      from: min,
      to: max
    };
  }
}
const FLAT_JSON = 'flatJSON';

class Parser {
  out: DataMatrix;
  constructor (out: DataMatrix) {
    this.out = out;
  }

  parse (obj: unknown, type: SeriesRowType): void {
    const out = this.out;
    if (obj == null || typeof obj !== 'object') { throw error('flatJSON structure must be an object.'); }
    const objRec = obj as FlatJSON;
    // assert: obj is a {}
    if (objRec.format !== FLAT_JSON) { throw error('"format" field must contain the string "flatJSON".'); }
    const fields = this.checkFields(objRec.fields);
    const points = objRec.points;
    if (points == null || !Array.isArray(points)) { throw error('"points" field must be a list of data points.'); }
    // Refused before anything is written: an empty write has no extent to
    // record on the event.
    if (points.length === 0) { throw error('"points" field must contain at least one data point.'); }
    // assert: fields, points are both arrays
    if (!type.validateColumns(fields)) { throw error('"fields" field must contain valid field names for the series type.'); }
    if (!type.validateAllRows(points, fields)) { throw error('"points" matrix must contain correct data types according to series type.'); }
    out.columns = fields;
    out.setData(points);
    out.transform((columnName: string, cellValue: Element) => {
      try {
        if (type.isOptionalField(columnName) && cellValue === null) { return null; }
        const cellType = type.forField(columnName);
        const coercedValue = cellType.coerce(cellValue);
        return coercedValue;
      } catch (e) {
        throw error(`Error during field coercion of [${columnName}] => [${cellValue}]: ${e}`);
      }
    });
    keepLastPerDeltaTime(out);
  }

  checkFields (val: unknown): string[] {
    if (val == null) { throw error('Field names must be a list.'); }
    if (!Array.isArray(val)) { throw error('Field names must be a list.'); }
    for (const el of val) {
      if (typeof el !== 'string') { throw error('Field names must be strings.'); }
    }
    return val;
  }
}
/**
 * One point per deltaTime, the last one given winning (what a series engine
 * keeps when the same time is written twice). Without it, a single
 * multi-row upsert that touches one row twice fails on PostgreSQL.
 */
function keepLastPerDeltaTime (matrix: DataMatrix): void {
  const idx = matrix.columns.indexOf('deltaTime');
  if (idx < 0) return;
  const lastRowOf = new Map<Element, number>();
  matrix.data.forEach((row: RawRow, i: number) => lastRowOf.set(row[idx], i));
  if (lastRowOf.size === matrix.length) return;
  matrix.setData(matrix.data.filter((row: RawRow, i: number) => lastRowOf.get(row[idx]) === i));
}

export default DataMatrix;
export { DataMatrix };
export type { DataExtent };
