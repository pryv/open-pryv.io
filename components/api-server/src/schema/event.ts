/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * JSON Schema specification for events.
 */

const Action = require('./Action.ts');
const helpers = require('./helpers.ts');
const object = helpers.object;
const array = helpers.array;
const string = helpers.string;
const number = helpers.number;
const boolean = helpers.boolean;

export default function (action: string) {
  // read items === stored items
  if (action === Action.STORE) {
    action = Action.READ;
  }

  const schema = object({
    id: string(),
    time: number(),
    duration: number({ nullable: true }),
    streamIds: array(string(), { nullable: false, minItems: 1 }),
    type: string({ pattern: '^(series:)?[a-z0-9-]+/[a-z0-9-]+$' }),
    content: {},
    description: string({ nullable: true }),
    clientData: object({}, { nullable: true }),
    trashed: boolean({ nullable: true }),
    integrity: string({ nullable: true })
  }, {
    id: helpers.getTypeURI('event', action),
    additionalProperties: false
  });

  helpers.addTrackingProperties(schema, action);

  if (action !== Action.CREATE) {
    schema.properties.id = string();
  }

  if (action === Action.CREATE) {
    // Accept either: a system-stream id (e.g. ":system:foo"),
    // a legacy cuid v1/v2 id (^c + 24 chars, 25 total), or a
    // cuid2 id (24 lowercase alphanumeric, first char a letter).
    // The colon is not a regex special character, so it doesn't need escaping.
    // ajv compiles patterns with the `u` (unicode) flag, which rejects the
    // `\:` escape z-schema used to tolerate. Plain `:` works in both worlds.
    // Every alternative is anchored at both ends: the id must be ONLY that.
    schema.properties.id.pattern = '(^:[a-z0-9-]+:[a-z0-9A-Z-]{1,256}$)|(^c[a-z0-9-]{24}$)|(^[a-z][a-z0-9]{23}$)';
    // No `files` key: uploads are carried on the method context by the REST
    // multipart route, never in the params.
  }

  // forbid attachments except on read and update; on update the key is not
  // alterable, so the protected-field check refuses it (or drops it when
  // `updates.ignoreProtectedFields` is on)
  if (action === Action.READ) {
    schema.properties.attachments = attachments;
  } else if (action === Action.UPDATE) {
    schema.properties.attachments = { type: 'array' };
    // whitelist for properties that can be updated
    schema.alterableProperties = ['streamIds', 'time', 'duration', 'type',
      'content', 'references', 'description', 'clientData', 'trashed'];
  }

  switch (action) {
    case Action.READ:
      schema.required = ['id', 'streamIds', 'time', 'type',
        'created', 'createdBy', 'modified', 'modifiedBy'];
      break;
    case Action.CREATE:
      schema.required = ['type', 'streamIds'];
      break;
  }

  return schema;
}

export const attachments = array(object({
  id: string(),
  fileName: string(),
  type: string(),
  size: number(),
  readToken: string(),
  integrity: string()
}, {
  required: ['id', 'fileName', 'type', 'size', 'readToken'],
  additionalProperties: false
}));
