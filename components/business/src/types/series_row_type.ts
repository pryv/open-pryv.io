/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const logger = require('@pryv/boiler').getLogger('series_row_type');
const FIELD_DELTATIME = 'deltaTime';
const FIELD_TIMESTAMP = 'timestamp';

type EventType = {
  typeName (): string;
  fields (): string[];
  requiredFields (): string[];
  optionalFields (): string[];
  forField (name: string): { coerce (value: unknown): unknown };
};
type SeriesMeta = { time: number; [k: string]: unknown };

/** The series engines store deltaTimes as signed 64-bit integer nanoseconds. */
const MAX_DELTA_TIME_NANOS = 2 ** 63;
const NUMERIC_STRING = /^\d+(\.\d+)?$/;

// Represents the type of the deltaTime column in series input data: coerces a
// value in seconds (minus `eventTime`, non-zero when the client sent
// timestamps) into integer nanoseconds.
class SeriesDateType {
  deltaTo: number;
  constructor (eventTime: number) {
    this.deltaTo = eventTime;
  }

  secondsToNanos (secs: number): number {
    if (!Number.isFinite(secs)) { throw new Error('Deltatime must be a finite number'); }
    if (secs < 0) { throw new Error('Deltatime must be greater than 0'); }
    const nanos = Math.trunc(secs * 1000 * 1000 * 1000);
    if (nanos >= MAX_DELTA_TIME_NANOS) { throw new Error('Deltatime is out of range'); }
    return nanos;
  }

  coerce (value: unknown): number {
    switch (typeof value) {
      case 'number':
        return this.secondsToNanos(value - this.deltaTo);
      case 'string':
        if (!NUMERIC_STRING.test(value)) { break; }
        return this.secondsToNanos(Number.parseFloat(value) - this.deltaTo);
    }
    throw new Error(`Cannot coerce ${value} into deltaTime.`);
  }
}
// Represents the type of a row in series input data.
//

class SeriesRowType {
  eventType: EventType;

  seriesMeta: SeriesMeta | undefined;

  applyDeltaTimeToSerie: number;
  constructor (eventType: EventType) {
    this.eventType = eventType;
    this.applyDeltaTimeToSerie = 0;
  }

  setSeriesMeta (seriesMeta: SeriesMeta) {
    this.seriesMeta = seriesMeta;
  }

  // Returns the name of the type inside the series.
  //
  elementTypeName () {
    return this.eventType.typeName();
  }

  /**
   * Returns true if the columns given can be reconciled with this type.
   * WARNING If a 'timestamp' column is found, it is renamed to "deltaTime" in
   * `columnNames` (in place), and the deltaTime coercion of this instance then
   * converts timestamps to deltaTimes relative to the event time. Throws if
   * no series meta (event time) was set.
   */
  validateColumns (columnNames: string[]): boolean {
    const underlyingType = this.eventType;
    // A "timestamp" column is renamed to deltaTime, and the event time is
    // recorded so that the deltaTime coercion subtracts it.
    const timestampColumn = columnNames.indexOf(FIELD_TIMESTAMP);
    if (timestampColumn >= 0) {
      columnNames[timestampColumn] = FIELD_DELTATIME;
      if (!this.seriesMeta) {
        throw new Error('Cannot transform to timestamp without knwowing the seriesMeta time');
      }
      this.applyDeltaTimeToSerie = this.seriesMeta.time;
    }
    // These names are all allowed once:
    const allowedFields = new Set(underlyingType.fields());
    allowedFields.add(FIELD_DELTATIME);
    logger.debug('Allowed are ', allowedFields);
    // Accumulator for the fields that we've already seen.
    const seenFields = new Set();
    for (const field of columnNames) {
      if (!allowedFields.has(field)) {
        logger.debug(`Field '${field}' is not allowed.`);
        return false;
      }
      // Fields are only allowed once; otherwise the storage op would be
      // ambiguous.
      if (seenFields.has(field)) {
        logger.debug(`Duplicate field '${field}'.`);
        return false;
      }
      seenFields.add(field);
    }
    // Now this looks valid: Only allowed fields and every field just once.
    // Let's see if we have all required fields:
    const requiredFields = new Set(underlyingType.requiredFields());
    requiredFields.add(FIELD_DELTATIME);
    for (const requiredField of requiredFields) {
      if (!seenFields.has(requiredField)) {
        logger.debug(`Field '${requiredField}' is required, but was not present.`);
        return false;
      }
    }
    return true;
  }

  /** Returns true if all the rows in the given row array are valid for this
   * type.
   */
  validateAllRows (rows: unknown[], columnNames: string[]): boolean {
    for (const row of rows) {
      if (!this.isRowValid(row, columnNames)) {
        logger.debug('Invalid row: ', row, columnNames.length);
        return false;
      }
    }
    return true;
  }

  /** Returns true if the given row (part of the input from the client) is an
   * array with one cell per column. Cell values are checked later, when
   * coerced.
   *
   * Normal order of operations (see `DataMatrix.parse`):
   *
   *  1) Check `columnNames` (`{@link validateColumns}`).
   *  2) For each row: `isRowValid`?
   *  3) For each cell: `coerce` into the target type (`forField`).
   *
   * @param row  A row parsed from client input, could be any type.
   * @param columnNames  A list of column names the client
   *  provided. Check these first using `validateColumns`.
   */
  isRowValid (row: unknown, columnNames: string[]): boolean {
    // A valid row is an array of cells.
    if (!Array.isArray(row)) { return false; }
    // It has the correct length. (Assumes that columnNames is right)
    if ((row as unknown[]).length !== columnNames.length) { return false; }
    // Everything looks good.
    return true;
  }

  // As part of being an EventType, return the name of this type.
  //
  typeName () {
    return 'series:' + this.eventType.typeName();
  }

  /** Returns the type of a single cell with column name `name`.
   */
  forField (name: string) {
    if (name === FIELD_DELTATIME) {
      return new SeriesDateType(this.applyDeltaTimeToSerie);
    } else {
      return this.eventType.forField(name);
    }
  }

  // The event type's optional fields. See `requiredFields` for the mandatory
  // ones, and `fields` for all of them.
  //
  optionalFields () {
    return this.eventType.optionalFields();
  }

  // True if the field is an optional field of the event type.
  isOptionalField (name: string): boolean {
    return this.optionalFields().includes(name);
  }

  // What fields MUST be present?
  //
  requiredFields () {
    return [FIELD_DELTATIME].concat(this.eventType.requiredFields());
  }

  fields () {
    return [FIELD_DELTATIME].concat(this.eventType.fields());
  }

  isSeries () {
    return true;
  }

  callValidator (_validator: unknown, _content: unknown) {
    return Promise.reject(new Error('No validation for series row types.'));
  }
}
export default SeriesRowType;
export { SeriesRowType };
