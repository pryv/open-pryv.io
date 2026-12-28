/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import * as helpers from './helpers.ts';
import { ID_PREFIX, MAX_SUFFIX } from 'cmc/src/relationshipRecord.ts';

/**
 * JSON Schema specification of the relationship reach methods.
 */

const REACH_ID = { type: 'string', pattern: '^[pg][a-z2-7]{26}$' };

const roster = {
  params: helpers.object({
    scope: REACH_ID,
    // A query string carries numbers as strings.
    limit: { type: ['integer', 'string'], pattern: '^[1-9][0-9]{0,3}$', minimum: 1, maximum: 1000 },
    after: { type: 'string', maxLength: 512 },
  }, {
    additionalProperties: false
  })
};
export { roster };

const access = {
  params: helpers.object({
    id: { type: 'string', pattern: '^p[a-z2-7]{26}$' },
    scope: REACH_ID,
    permissions: {
      type: 'array',
      minItems: 1,
      maxItems: 1000,
      items: helpers.object({
        streamId: { type: 'string', minLength: 1, maxLength: 512 },
        level: { type: 'string' },
      }, { required: ['streamId', 'level'], additionalProperties: false }),
    },
    expireAfter: { type: 'number' },
  }, {
    required: ['id'],
    additionalProperties: false
  })
};
export { access };

// The id of a relationship record event: the prefix, 32 hex digits, an
// optional suffix 1 to MAX_SUFFIX (relationshipRecord.ts).
const suffixes = Array.from({ length: MAX_SUFFIX }, (_v, i) => String(i + 1)).join('|');
const RECORD_EVENT_ID = { type: 'string', pattern: '^' + ID_PREFIX + '[0-9a-f]{32}(_(' + suffixes + '))?$' };

const id = {
  params: helpers.object({
    relationshipEventId: RECORD_EVENT_ID,
  }, {
    required: ['relationshipEventId'],
    additionalProperties: false
  })
};
export { id };
