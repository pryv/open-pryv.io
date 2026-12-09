/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * SeriesConnection interface.
 * InfluxConnection, PGSeriesConnection and SeriesConnectionSQLite implement
 * these methods.
 */

export type SeriesPoint = {
  measurement?: string;
  tags?: Record<string, string>;
  fields?: Record<string, unknown>;
  timestamp?: number;
  [k: string]: unknown;
};

/** The namespace (one per user, the "database") a call targets. */
export type SeriesNamespaceOptions = { database: string };

export interface SeriesConnection {
  createDatabase (name: string): Promise<void> | void;
  dropDatabase (name: string): Promise<void> | void;
  /**
   * Move every point of namespace `from` into namespace `to` (created if
   * needed, merged with what it holds), then remove `from`. A point both
   * hold (same measurement and time) keeps the target's values. No-op when
   * `from` holds nothing, and creates nothing then. Shared conformance case:
   * `conformance/SeriesConnection.test.js`.
   */
  renameDatabase (from: string, to: string): Promise<void> | void;
  /** Write `points` of one measurement into the namespace `options.database`. */
  writeMeasurement (measurement: string, points: SeriesPoint[], options: SeriesNamespaceOptions): Promise<void> | void;
  /** Remove one measurement of the namespace `dbName`. */
  dropMeasurement (measurement: string, dbName: string): Promise<void> | void;
  /** Write points, each naming its measurement, into the namespace `options.database`. */
  writePoints (points: SeriesPoint[], options: SeriesNamespaceOptions): Promise<void> | void;
  /** Run an InfluxQL statement (the subset every engine reads) against the namespace `options.database`. */
  query (q: string, options: SeriesNamespaceOptions): Promise<unknown> | unknown;
  getDatabases (): Promise<string[]> | string[];
}

const REQUIRED_METHODS: string[] = [
  'createDatabase',
  'dropDatabase',
  'renameDatabase',
  'writeMeasurement',
  'dropMeasurement',
  'writePoints',
  'query',
  'getDatabases'
];

function validateSeriesConnection (instance: unknown): SeriesConnection {
  const obj = instance as Record<string, unknown>;
  for (const method of REQUIRED_METHODS) {
    if (typeof obj[method] !== 'function') {
      throw new Error(`SeriesConnection implementation missing method: ${method}`);
    }
  }
  return obj as unknown as SeriesConnection;
}

export { validateSeriesConnection, REQUIRED_METHODS };
