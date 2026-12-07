/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * JSON Schema specification for event streams.
 */

const Action = require('./Action.ts');
const helpers = require('./helpers.ts');
const object = helpers.object;
const array = helpers.array;
const string = helpers.string;
const boolean = helpers.boolean;

type SchemaObj = { properties: Record<string, unknown>; required?: string[]; alterableProperties?: string[]; [k: string]: unknown };

/**
 * @param ignoreChildren On READ, true leaves `children` optional (required otherwise)
 * @param refToStreamSchema `$ref` for the items of `children` (the schema itself when absent)
 */
export default function (action: string, ignoreChildren: boolean, refToStreamSchema?: string) {
  const schema: SchemaObj = {
    id: helpers.getTypeURI('stream', action),
    type: 'object',
    additionalProperties: false,
    properties: {
      id: string({ minLength: 1 }),
      name: string({ minLength: 1 }),
      parentId: string({ nullable: true, minLength: 1 }),
      clientData: object({}, { nullable: true }),
      trashed: boolean({ nullable: true }),
      // returned on READ; accepted and dropped by streams.create to simplify
      // interaction with client frameworks; not alterable on update
      children: array({ $ref: refToStreamSchema || '#' }, { nullable: true }),
      childrenHidden: boolean({ nullable: true })
    }
  };

  helpers.addTrackingProperties(schema, action);

  switch (action) {
    case Action.READ:
      schema.required = ['id', 'name', 'parentId',
        'created', 'createdBy', 'modified', 'modifiedBy'];
      if (!ignoreChildren) {
        schema.required.push('children');
      }
      break;
    case Action.STORE:
      schema.required = ['id', 'name', 'parentId',
        'created', 'createdBy', 'modified', 'modifiedBy'];
      break;
    case Action.CREATE:
      schema.required = ['name'];
      break;
    case Action.UPDATE:
      // whitelist for properties that can be updated
      schema.alterableProperties = ['name', 'parentId',
        'clientData', 'trashed'];
      break;
  }

  return schema;
}
