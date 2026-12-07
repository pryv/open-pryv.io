/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
/**
 * Converters to common query logic for the engines' local stores
 * (store query and options to the list of query items they translate).
 */
import { createRequire } from 'node:module';
import type { EventsQueryState } from '../interfaces/_shared/types.ts';
import type { NormalizedCondition } from './contentQueryConditions.ts';
const require = createRequire(import.meta.url);

const timestamp = require('unix-timestamp');
const DELTA_TO_CONSIDER_IS_NOW = 5; // 5 seconds

const localStoreEventQueries = {
  localStorePrepareOptions,
  localStorePrepareQuery
};

export { localStoreEventQueries, localStorePrepareOptions, localStorePrepareQuery };

type StoreOptions = {
  sortAscending?: boolean;
  skip?: number | null;
  limit?: number | null;
};
type StoreQuery = {
  state?: EventsQueryState | string;
  modifiedSince?: number | null;
  types?: string[];
  streams?: unknown[];
  fromTime?: number | null;
  toTime?: number | null;
  running?: boolean;
  content?: NormalizedCondition[];
  clientData?: NormalizedCondition[];
};
type LocalQueryItem = { type: string; content: unknown };
type LocalOptions = {
  sort: { time: 1 | -1 };
  skip?: number | null;
  limit?: number | null;
};

/**
 * Convert store API options params to local store options
 */
function localStorePrepareOptions (options: StoreOptions): LocalOptions {
  const localOptions: LocalOptions = {
    sort: { time: options.sortAscending ? 1 : -1 },
    skip: options.skip,
    limit: options.limit
  };
  return localOptions;
}

/**
 * Convert store API query params to an array of queries
 */
function localStorePrepareQuery (query: StoreQuery): LocalQueryItem[] {
  const localQuery: LocalQueryItem[] = [];
  // trashed
  switch (query.state) {
    case 'trashed':
      localQuery.push({ type: 'equal', content: { field: 'trashed', value: true } });
      break;
    case 'all':
      break;
    default:
      localQuery.push({ type: 'equal', content: { field: 'trashed', value: false } });
  }

  // modified since
  if (query.modifiedSince != null) {
    localQuery.push({ type: 'greater', content: { field: 'modified', value: query.modifiedSince } });
  }

  // types
  if (query.types && query.types.length > 0) {
    localQuery.push({ type: 'typesList', content: query.types });
  }

  // if streams are defined
  if (query.streams && query.streams.length !== 0) {
    localQuery.push({ type: 'streamsQuery', content: query.streams });
  }

  // content / clientData JSON conditions (one item per condition, ANDed)
  for (const fieldConditions of [query.content, query.clientData]) {
    if (fieldConditions == null) continue;
    for (const condition of fieldConditions) {
      localQuery.push({ type: 'jsonCondition', content: condition });
    }
  }

  // -------------- time selection -------------- //
  if (query.toTime != null) {
    localQuery.push({ type: 'lowerOrEqual', content: { field: 'time', value: query.toTime } });
  }

  // running
  if (query.running) {
    localQuery.push({ type: 'equal', content: { field: 'endTime', value: null } });
  } else if (query.fromTime != null) {
    const now = timestamp.now() - DELTA_TO_CONSIDER_IS_NOW;
    if (query.fromTime <= now && (query.toTime == null || query.toTime >= now)) { // timeFrame includes now
      localQuery.push({ type: 'greaterOrEqualOrNull', content: { field: 'endTime', value: query.fromTime } });
    } else {
      localQuery.push({ type: 'greaterOrEqual', content: { field: 'endTime', value: query.fromTime } });
    }
  }
  return localQuery;
}
