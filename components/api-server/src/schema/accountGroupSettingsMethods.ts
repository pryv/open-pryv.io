/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import * as helpers from './helpers.ts';
import { MEMBER_ATTRIBUTIONS } from 'business/src/cmcGroupSettings.ts';

/**
 * JSON Schema specification of the group account settings methods.
 */

const get = {
  params: helpers.object({})
};
export { get };

const set = {
  params: helpers.object({
    memberAttribution: helpers.string({ enum: [...MEMBER_ATTRIBUTIONS] })
  }, {
    required: ['memberAttribution'],
    additionalProperties: false
  })
};
export { set };
