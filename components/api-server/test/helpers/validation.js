/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
/**
 * Helper stuff for validating objects against schemas.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const ErrorIds = require('errors').ErrorIds;
const Action = require('../../src/schema/Action.ts');
const encryption = require('utils').encryption;
const { jsonValidator } = require('utils');
const validator = jsonValidator();
const assert = require('node:assert');
const util = require('util');
const _ = require('lodash');
const accountStreams = require('business/src/system-streams/index.ts');
const { removeSystemEvents, removeSystemStreams, separateSystemEvents } = require('test-helpers/src/systemStreamFilters.ts');
const { integrity } = require('business');

/**
 * Expose common JSON schemas.
 */
export const schemas = {
  access: require('../../src/schema/access.ts').default,
  event: require('../../src/schema/event.ts').default,
  stream: require('../../src/schema/stream.ts').default,
  user: require('../../src/schema/user.ts').default,
  errorResult: {
    type: 'object',
    additionalProperties: false,
    properties: {
      error: require('../../src/schema/methodError.ts'),
      meta: { type: 'object' }
    },
    required: ['error', 'meta']
  }
};

/**
 * Checks the given response matches basic expectations. `meta` is left out
 * of the checks (and put back afterwards); the integrity of a returned
 * access, event, events and event deletions is checked when integrity is on.
 *
 * @param {Object} response
 * @param {Object} expected Properties:
 *    - {Number} status
 *    - {Object} [schema] JSON schema of the body (also checks it is JSON)
 *    - {Function} [sanitizeFn] A data cleanup function to apply before comparing the body
 *    - {String} [sanitizeTarget] The key of the body property to apply `sanitizeFn` to
 *      (required with `sanitizeFn`)
 *    - {Object} [body] Expected body, compared deeply
 * @param {Function} [done]
 */
export const check = function (response, expected, done) {
  assert.ok(response, '"response" must be a valid HTTP response object');

  assert.strictEqual(response.statusCode, expected.status);

  // ignore common metadata
  const meta = response.body.meta;
  delete response.body.meta;

  if (expected.schema) {
    checkJSON(response, expected.schema);
  }
  // service info also has an `access` property (a URL); its `api` tells it apart
  if (response.body.access != null && response.body.api == null) {
    checkAccessIntegrity(response.body.access);
  }
  if (response.body.event != null) {
    checkEventIntegrity(response.body.event);
  }
  if (response.body.events != null) {
    response.body.events.forEach(checkEventIntegrity);
  }
  if (response.body.eventDeletions != null) {
    response.body.eventDeletions.forEach(checkEventDeletionIntegrity);
  }

  if (expected.sanitizeFn) {
    assert.ok(expected.sanitizeTarget);
    expected.sanitizeFn(response.body[expected.sanitizeTarget]);
  }
  if (expected.body) {
    try {
      assert.deepStrictEqual(response.body, expected.body);
    } catch (e) {
      if (e.message) e.message = e.message.substring(0, 3000);
      throw (e);
    }
  }

  // restore ignored metadata
  response.body.meta = meta;

  if (done) { done(); }
};

function checkEventDeletionIntegrity (e) {
  // deletion integrity can be null
  if (e.integrity != null) checkEventIntegrity(e);
}

function checkEventIntegrity (e) {
  if (!integrity.events.isActive) return;
  const int = integrity.events.hash(e);
  if (e.integrity !== int) {
    throw (new Error('Received item with bad integrity checkum. \nexpected [' + int + '] \ngot: \n' + JSON.stringify(e, null, 2)));
  }
}

function checkAccessIntegrity (access) {
  if (!integrity.accesses.isActive) return;
  const int = integrity.accesses.hash(access);
  if (access.integrity !== int) {
    throw (new Error('Received item with bad integrity checkum. \nexpected [' + int + '] \ngot: \n' + JSON.stringify(access, null, 2)));
  }
}

/**
 * Specific check for errors. With `done`, an assertion failure is passed to
 * it instead of being thrown.
 *
 * @param {Object} response
 * @param {Object} expected Properties:
 *    - {Number} status
 *    - {String} id The expected `error.id`
 *    - {Object} [data] The expected `error.data`, compared deeply
 * @param {Function} [done]
 */
export const checkError = function (response, expected, done) {
  try {
    assert.strictEqual(response.statusCode, expected.status);
    checkJSON(response, schemas.errorResult);

    const error = response.body.error;
    assert.strictEqual(error.id, expected.id);

    if (expected.data != null) {
      assert.deepStrictEqual(error.data, expected.data);
    }
    if (done) done();
  } catch (e) {
    if (done) return done(e);
    throw (e);
  }
};

function checkJSON (response, schema) {
  assert.ok(response.headers['content-type'].includes('application/json'));
  checkSchema(response.body, schema);
}

/**
 * Checks the given data against the given JSON schema.
 *
 * @param data
 * @param {Object} schema
 */
function checkSchema (data, schema) {
  assert.strictEqual(validator.validate(data, schema), true,
    util.inspect(validator.getLastErrors(), { depth: 5 }));
}
export { checkSchema };

/**
 * Checks the given item against its 'STORE' schema identified by the given name.
 *
 * @param {Object} item
 * @param {String} schemaName
 */
export const checkStoredItem = function (item, schemaName) {
  checkSchema(item, schemas[schemaName](Action.STORE));
};

function checkMeta (parentObject) {
  assert.ok(parentObject.meta);

  const meta = parentObject.meta;

  assert.match(meta.apiVersion, /^\d+\.\d+\.\d+/);
  assert.match(meta.serverTime + '', /^\d+\.?\d*$/);
  assert.ok(meta.serial);
}
export { checkMeta };

/**
 * Specific error check for convenience.
 */
export const checkErrorInvalidParams = function (res, done) {
  assert.strictEqual(res.statusCode, 400);

  checkJSON(res, schemas.errorResult);
  const body = res.body;
  const error = body.error;

  assert.ok(error);
  assert.strictEqual(error.id, ErrorIds.InvalidParametersFormat);
  assert.ok(res.body.error.data); // expect validation errors

  if (done) done();
};

/**
 * Specific error check for convenience.
 */
export const checkErrorInvalidAccess = function (res, done) {
  assert.strictEqual(res.statusCode, 401);

  checkJSON(res, schemas.errorResult);
  assert.strictEqual(res.body.error.id, ErrorIds.InvalidAccessToken);

  if (done) done();
};

/**
 * Specific error check for convenience.
 */
export const checkErrorForbidden = function (res, done) {
  assert.strictEqual(res.statusCode, 403);
  checkJSON(res, schemas.errorResult);
  assert.strictEqual(res.body.error.id, ErrorIds.Forbidden);

  if (done) done();
};

/**
 * Specific error check for convenience.
 */
export const checkErrorUnknown = function (res, done) {
  assert.strictEqual(res.statusCode, 404);

  checkJSON(res, schemas.errorResult);
  assert.strictEqual(res.body.error.id, ErrorIds.UnknownResource);

  if (done) done();
};

/**
 * Checks equality between the given objects, allowing for a difference of less than 2 seconds
 * in `created`, `modified` and `deleted` (each checked only when `expected` has it).
 * `createdBy` / `modifiedBy` are ignored when `expected` has none, and `integrity` when
 * `expected` has none. Recurses into `children` and `attachments` (matched by id) when
 * `expected` has them. Neither object is modified; `verifiedProps` (the properties left out
 * of the final deep comparison) is extended in place.
 *
 * @returns {boolean} true when a time was matched approximately rather than exactly
 *   (a nested attachment's result is not included)
 */
export { checkObjectEquality };
function checkObjectEquality (actual, expected, verifiedProps = []) {
  let isApprox = false;
  if (expected.created) {
    checkApproxTimeEquality(actual.created, expected.created);
    isApprox = isApprox || actual.created !== expected.created;
  }
  verifiedProps.push('created');

  if (!expected.createdBy) {
    verifiedProps.push('createdBy');
  }

  if (expected.modified) {
    checkApproxTimeEquality(actual.modified, expected.modified);
    isApprox = isApprox || actual.modified !== expected.modified;
  }
  verifiedProps.push('modified');

  if (expected.deleted) {
    checkApproxTimeEquality(actual.deleted, expected.deleted);
    isApprox = isApprox || actual.deleted !== expected.deleted;
  }
  verifiedProps.push('deleted');

  if (!expected.modifiedBy) {
    verifiedProps.push('modifiedBy');
  }

  if (expected.children != null) {
    assert.ok(actual.children);
    assert.strictEqual(actual.children.length, expected.children.length);

    for (let i = 0, n = expected.children.length; i < n; i++) {
      const subApprox = checkObjectEquality(actual.children[i], expected.children[i]);
      isApprox = isApprox || subApprox;
    }
  }
  verifiedProps.push('children');

  if (expected.attachments != null) {
    assert.ok(actual.attachments);

    assert.strictEqual(actual.attachments.length, expected.attachments.length,
      `Must have ${expected.attachments.length} attachments.`);

    const expectMap = new Map();
    for (const ex of expected.attachments) { expectMap.set(ex.id, ex); }

    for (const act of actual.attachments) {
      const ex = expectMap.get(act.id);
      assert.ok(ex != null);

      checkObjectEquality(act, ex);
    }
  }
  verifiedProps.push('attachments');

  // Integrity is a storage-layer hash derived from the other fields, never
  // authored by the test caller: compare it only when `expected` carries one,
  // whether or not the times matched exactly.
  if (expected.integrity == null) verifiedProps.push('integrity');

  const remaining = _.omit(actual, verifiedProps);
  const expectedRemaining = _.omit(expected, verifiedProps);
  assert.deepStrictEqual(remaining, expectedRemaining);
  return isApprox; // (forward to eventual recursive calls)
}

function checkApproxTimeEquality (actual, expected, epsilon = 2) {
  const diff = (expected - actual);
  assert.ok(Math.abs(diff) < epsilon);
}

/**
 * @param response
 * @param {Array} expectedHeaders Each item must have name and value properties.
 */
export const checkHeaders = function (response, expectedHeaders) {
  expectedHeaders.forEach(function (expected) {
    const value = response.headers[expected.name.toLowerCase()];
    assert.ok(value);
    if (expected.value) {
      assert.strictEqual(value, expected.value);
    }
    if (expected.valueRegExp) {
      assert.match(value, expected.valueRegExp);
    }
  });
};

/**
 * Checks file read token validity for the event(s)' attachments.
 *
 * @param {Object|Array} eventOrEvents
 * @param access
 * @param secret
 */
export const checkFilesReadToken = function (eventOrEvents, access, secret) {
  if (Array.isArray(eventOrEvents)) {
    eventOrEvents.forEach(checkEvent);
  } else {
    checkEvent(eventOrEvents);
  }

  function checkEvent (evt) {
    if (!evt.attachments) { return; }

    evt.attachments.forEach(function (att) {
      assert.strictEqual(att.readToken, encryption.fileReadToken(att.id, access.id, access.token, secret));
    });
  }
};

/**
 * Strips off per-client read-only properties such as `attachments[].readToken`.
 * Does nothing if no event is passed.
 *
 * @param {Object} event
 */
export const sanitizeEvent = function (event) {
  if (!event) { return; }

  if (event.attachments) {
    event.attachments.forEach(function (att) {
      delete att.readToken;
    });
  }

  return event;
};

/**
 * Array counterpart of `sanitizeEvent`.
 *
 * @param {Array} events
 */
export const sanitizeEvents = function (events) {
  if (!events) { return; }

  events.forEach(sanitizeEvent);
  return events;
};

/**
 * Strips off items deletions from the given array.
 *
 * @param {Array} items
 * @returns {Array}
 */
export const removeDeletions = function (items) {
  return items.filter(function (e) { return !e.deleted; });
};

/**
 * Strips off items deletions and history from the given array
 *
 * @param {Array} items
 * @returns {Array}
 */
export const removeDeletionsAndHistory = function (items) {
  return items.filter(function (e) { return !(e.deleted || e.headId); });
};

export const removeAccountStreamsEvents = function (items) {
  return removeSystemEvents(items);
};

/** Types of the read-only events the server derives inside account streams (one per base field). */
export const DERIVED_ACCOUNT_EVENT_TYPES = ['verification/email'];

/**
 * Splits API results into ordinary events, account field events (one per
 * field) and derived account events (e.g. the `verification/email` event that
 * accompanies the email).
 */
export const separateAccountStreamsAndOtherEvents = function (items) {
  const { events, systemEvents } = separateSystemEvents(items);
  return {
    events,
    accountStreamsEvents: systemEvents.filter((e) => !DERIVED_ACCOUNT_EVENT_TYPES.includes(e.type)),
    derivedAccountEvents: systemEvents.filter((e) => DERIVED_ACCOUNT_EVENT_TYPES.includes(e.type))
  };
};

export const removeAccountStreams = function (streams) {
  return removeSystemStreams(streams);
};

export const addStoreStreams = async function (streams, storesId, atTheEnd) {
  const { getMall } = require('mall');
  const streamsUtils = require('mall/src/helpers/streamsUtils.ts');

  // -- ADD stores
  const mall = await getMall();
  for (const storeDescription of [...mall.storeDescriptionsByStore.values()].reverse()) {
    if (isShown(storeDescription.id)) {
      const stream = streamsUtils.createStoreRootStream(storeDescription, {
        children: [],
        childrenHidden: true // To be discussed
      });
      if (atTheEnd) {
        streams.push(stream);
      } else {
        streams.unshift(stream);
      }
    }
  }
  return streams;

  function isShown (storeId) {
    const storeDataUtils = require('mall/src/helpers/storeDataUtils.ts');
    // Passthrough stores (local, account) don't have pseudo-root streams
    if (storeDataUtils.isPassthroughStore(storeId)) return false;
    // The managed store's root is never listed with the other stores' roots
    // (it is reached only by asking for it).
    if (storeId === '_managed') return false;
    if (storesId == null) return true;
    return storesId.includes(storeId);
  }
};

/*
 * Removes the tracking properties (`created`, `createdBy`, `modified`,
 * `modifiedBy`) from the given item, in place.
 */
export const removeTrackingPropertiesForOne = function (item) {
  if (item == null) return;
  delete item.created;
  delete item.createdBy;
  delete item.modified;
  delete item.modifiedBy;
  return item;
};

/**
 * Array counterpart of `removeTrackingPropertiesForOne`.
 */
export const removeTrackingProperties = function (items) {
  items.forEach(removeTrackingPropertiesForOne);
  return items;
};

/**
 * Checks that every shown account stream (except `storageUsed`) has an event
 * among the given ones, of the stream's type. Derived account events are
 * skipped.
 */
export const validateAccountEvents = function (actualAccountEvents) {
  const expectedAccountStreams = Object.fromEntries(Object.entries(accountStreams.accountMap).filter(([, s]) => s.isShown));
  delete expectedAccountStreams[':_system:storageUsed'];
  // iterate through expected account events and check that they exists in actual
  // account events
  const expectedSreamIds = Object.keys(expectedAccountStreams);
  expectedSreamIds.forEach(streamId => {
    let foundEvent = false;
    actualAccountEvents.forEach(event => {
      if (DERIVED_ACCOUNT_EVENT_TYPES.includes(event.type)) return; // derived, not the field itself
      if (event.streamIds.includes(streamId)) {
        foundEvent = true;
        // validate type
        assert.strictEqual(event.type, expectedAccountStreams[streamId].type, `type mismatch between ${JSON.stringify(event)} and ${JSON.stringify(expectedAccountStreams[streamId])}`);
      }
    });
    assert.strictEqual(foundEvent, true, `account event ${streamId} not found.`);
  });
};
