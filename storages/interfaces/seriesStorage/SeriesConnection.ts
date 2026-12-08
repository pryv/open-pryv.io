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
  writeMeasurement (measurement: string, points: SeriesPoint[]): Promise<void> | void;
  dropMeasurement (measurement: string): Promise<void> | void;
  writePoints (points: SeriesPoint[]): Promise<void> | void;
  query (q: string | object): Promise<unknown> | unknown;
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
