/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { InfluxConnection } = require('../src/influx_connection.ts');
const conformanceTests = require('./conformance/InfluxConnection.test').default;
const helpers = require('../../../test/helpers');

// Read host/port from config so checkouts running several influxd instances
// on offset ports don't silently hit each other's data.
const engineConfig = helpers.getEngineConfig('influxdb', require('../manifest.json'));

const seriesConformanceTests = require('storages/interfaces/seriesStorage/conformance/SeriesConnection.test.js').default;

describe('[ICFM] InfluxConnection conformance', () => {
  conformanceTests(() => new InfluxConnection({ host: engineConfig.host, port: engineConfig.port }));
});

describe('[ICSC] SeriesConnection conformance (InfluxDB)', () => {
  seriesConformanceTests(
    () => new InfluxConnection({ host: engineConfig.host, port: engineConfig.port }),
    (prefix) => prefix + Date.now() + Math.random().toString(36).slice(2, 8)
  );
});
