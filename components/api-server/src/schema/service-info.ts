/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * JSON Schema specification for the service info (`service.info`).
 */

const helpers = require('./helpers.ts');
const object = helpers.object;
const string = helpers.string;
const array = helpers.array;

export default function () {
  const schema = object({
    serial: string(),
    api: string(),
    access: string(),
    register: string(),
    name: string(),
    home: string(),
    support: string(),
    terms: string(),
    eventTypes: string(),
    assets: object({}),
    features: object({}),
    // Platform version. SDKs read it to choose the registration call: the
    // lib-js client posts to `<register>users` from 1.6.0 on (and when the
    // version is absent), and to the legacy `<register>user` form below
    // 1.6.0.
    version: string(),
    // Optional list of adapter base URLs. Adapters are transient converters
    // between Pryv and an external standard (e.g. iCalendar). Each URL serves
    // the adapter's web UI and a `manifest.json` under it; clients fetch
    // `<url>/manifest.json` for the adapter's name, type, version and
    // capabilities. `{username}` templating is allowed, as for `api`.
    adapters: array(string(), { nullable: true }),
    // Optional root URL of the platform's account app (self-service account
    // pages); the lib-js sign-in button links to it.
    account: string(),
    // Optional administration portal: its address and the portal contract
    // this core implements (an integer).
    portal: object({ contract: helpers.number(), url: string() }, { required: ['contract', 'url'] })
  }, {
    required: ['serial', 'api', 'access', 'register', 'name', 'home', 'support', 'terms', 'eventTypes'],
    additionalProperties: false
  });

  return schema;
}
