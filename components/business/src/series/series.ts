/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const DataMatrix = require('./data_matrix.ts').default;

type Timestamp = number;
type SeriesQuery = {
  from?: Timestamp;
  to?: Timestamp;
};
type SeriesConnection = {
  writeMeasurement: (measurement: string, points: unknown[], options: { database: string }) => Promise<unknown>;
  query: (statement: string, options: { database: string }) => Promise<unknown[]>;
};
type Row = {
  toStruct (): Record<string, unknown> & { deltaTime?: number };
  get (field: string): unknown;
};
type SeriesData = {
  eachRow (cb: (row: Row) => void): void;
};

/**
 * The largest deltaTime (seconds) a series point can have: the series engines
 * store deltaTimes as 64-bit integer nanoseconds. A query bound beyond it is
 * not sent to the engine (it does not fit their time type, and beyond the
 * year 275760 not even a date): it is resolved here.
 */
const MAX_DELTA_TIME_S = 2 ** 63 / 1e9;

/**
 * Convert a timestamp (seconds) or ISO string to a quoted date string
 * for InfluxQL / series WHERE clauses.
 * @param v - timestamp in seconds or ISO date string
 */
function timestampToDateString (v: number | string): string {
  const date = new Date(typeof v === 'number' ? v * 1000 : v);
  return "'" + date.toISOString().replace('T', ' ').replace('Z', '000000') + "'";
}

/** Represents a single data series.
 *
 * This is the high level internal interface to series. Series can be
 * manipulated through this interface.
 */
class Series {
  namespace: string;

  name: string;

  connection: SeriesConnection;
  /** Internal constructor, creates a series with a given name in the namespace
   * given.
   */
  constructor (conn: SeriesConnection, namespace: string, name: string) {
    this.connection = conn;
    this.namespace = namespace;
    this.name = name;
  }

  /** Append data to this series.
   *
   * This will append the data given in `data` to this series. You should
   * make sure that the data matches the event this series is linked to before
   * calling this method.
   *
   * @param data  - data to store to the series
   * @return - promise that resolves once the data is stored
   */
  append (data: SeriesData) {
    const appendOptions = {
      database: this.namespace
    };
    const points: Array<{ tags: unknown[]; fields: Record<string, unknown>; timestamp: unknown }> = [];
    // Transform all data rows into a measurement point. Transform of rows
    // is done via toStruct in DataMatrix.Row.
    const toMeasurement = (row: Row) => {
      const struct = row.toStruct();

      delete struct.deltaTime;
      const deltaTime = row.get('deltaTime');
      return {
        tags: [],
        fields: struct,
        timestamp: deltaTime
      };
    };
    data.eachRow((row: Row) => {
      points.push(toMeasurement(row));
    });
    return this.connection.writeMeasurement(this.name, points, appendOptions);
  }

  /** Queries the series for the points with `from <= deltaTime < to`
   * (seconds; an absent bound sets no limit, a zero `to` matches no point
   * since deltaTimes are never negative), in time order, and
   * resolves to a data matrix.
   */
  query (query: SeriesQuery) {
    const queryOptions = { database: this.namespace };
    // No stored point at or after a `from` above the range, nor before a `to` under it.
    if ((query.from != null && query.from > MAX_DELTA_TIME_S) || (query.to != null && query.to < -MAX_DELTA_TIME_S)) {
      return Promise.resolve(DataMatrix.empty());
    }
    const measurementName = this.name;
    const condition = this.buildExpression(query);
    const wherePart = condition.length > 0 ? 'WHERE ' + condition.join(' AND ') : '';
    const statement = `
      SELECT * FROM "${measurementName}"
      ${wherePart}
      ORDER BY time ASC
    `;
    return this.connection
      .query(statement, queryOptions)
      .then((rows) => this.transformResult(rows as Array<Record<string, unknown>>));
  }

  /** Transforms the rows a series query returns into a data matrix, the
   * engine's `time` column (milliseconds) becoming `deltaTime` (seconds).
   */
  transformResult (result: Array<Record<string, unknown>>) {
    if (result.length <= 0) { return DataMatrix.empty(); }
    // assert: result.length > 0
    const headers = Object.keys(result[0]);
    const data = result.map((e: Record<string, unknown>) => headers.map((h) => e[h]));
    // Replace influx 'time' with 'deltaTime'
    const idx = headers.indexOf('time');
    if (idx >= 0) { headers[idx] = 'deltaTime'; }
    for (const row of data) {
      row[idx] = +(row[idx] as number) / 1000;
    }
    return new DataMatrix(headers, data);
  }

  /** Builds an expression that can be used within `WHERE` from a query.
   */
  buildExpression (query: SeriesQuery): string[] {
    const subConditions: string[] = [];
    // A bound outside the stored range holds for every point: no condition.
    // A zero `from` holds for every point too; a zero `to` for none.
    if (query.from && query.from >= -MAX_DELTA_TIME_S) {
      subConditions.push(`time >= ${timestampToDateString(query.from)}`);
    }
    if (query.to != null && query.to <= MAX_DELTA_TIME_S) {
      subConditions.push(`time < ${timestampToDateString(query.to)}`);
    }
    return subConditions;
  }
}
export default Series;
export { Series };
