/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
//
const Series = require('./series.ts').default;
const NamespaceBatch = require('./namespace_batch.ts').default;
type ConnectionLike = { createDatabase: (name: string) => Promise<void> | void };

/** Repository of all series in this Pryv instance.
 */
class Repository {
  connection: ConnectionLike;
  /** Constructs a series repository based on a series storage connection
   * (InfluxDB, PostgreSQL or SQLite engine).
   *
   * @param influxConnection the series connection
   */
  constructor (influxConnection: ConnectionLike) {
    this.connection = influxConnection;
  }

  /** Return a series from a given namespace, creating the namespace if needed.
   *
   * Namespaces map to Pryv users (see `seriesNamespace`) and series to events.
   * The hfs-server's series metadata gives both.
   *
   * Example:
   *
   *    seriesRepo.get(...seriesMeta.namespaceAndName())
   */
  async get (namespace: string, name: string) {
    // Make sure that the database exists:
    await this.connection.createDatabase(namespace);
    return new Series(this.connection, namespace, name);
  }

  // Return a namespace batch that allows storing to multiple series at once,
  // creating the namespace if needed.
  //
  // Example:
  //
  //    const batch = await seriesRepo.makeBatch(namespace);
  //    await batch.store(batchRequest, measurementNameResolver);
  //
  async makeBatch (namespace: string) {
    // Make sure that the database exists:
    await this.connection.createDatabase(namespace);
    return new NamespaceBatch(this.connection, namespace);
  }
}
export default Repository;
export { Repository };
