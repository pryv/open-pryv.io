/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const helpers = require('api-server/src/schema/helpers.ts');
const validator = require('api-server/src/schema/validation.ts');

const { ALL_METHODS, ALL_METHODS_MAP } = require('./ApiMethods.ts');

/**
 * Validation of audit records and of the audit filter settings.
 */

const filterSchema = helpers.object({
  methods: helpers.object({
    include: helpers.array(helpers.string(), { nullable: false }),
    exclude: helpers.array(helpers.string(), { nullable: false })
  },
  {
    id: 'Audit Filter: methods',
    required: ['include', 'exclude'],
    additionalProperties: false
  })
},
{
  id: 'Audit Filter',
  additionalProperties: false
});

interface AuditEventLike {
  type?: string;
  createdBy?: string;
  streamIds?: string[];
  [k: string]: unknown;
}

interface AuditFilter {
  methods: {
    include: string[];
    exclude: string[];
  };
}

function eventForUser (userId: string | null | undefined, event: AuditEventLike | null | undefined): string | true {
  // a record of an account needs its id
  if (!userId) return 'missing userId passed in validation';
  return eventWithoutUser(event);
}

function eventWithoutUser (event: AuditEventLike | null | undefined): string | true {
  if (!event) return 'event is null';
  if (!event.type) return 'event.type is missisng';
  if (!event.createdBy) return 'event.createBy is missing';
  if (!event.streamIds || !Array.isArray(event.streamIds) || event.streamIds.length < 1) {
    return 'event.streamIds is invalid';
  }
  const typeSplit = event.type.split('/');
  // Real events use the `audit-log/*` family (CONSTANTS.EVENT_TYPE_VALID/ERROR,
  // plus the types of the records written directly: `audit-log/oauth`,
  // `audit-log/sso`, `audit-log/access`, `audit-log/account`, ...); test
  // fixtures use `log/*`. Accept both.
  if (typeSplit[0] !== 'log' && typeSplit[0] !== 'audit-log') {
    return ('event.type must be in the format "log/*" or "audit-log/*"');
  }
  return true;
}

function filter (filter: AuditFilter): void {
  const isValid = validator.validate(filter, filterSchema);
  if (!isValid) {
    throw new Error('Invalid "audit:filter" configuration parameter: \n' +
    JSON.stringify(filter, null, 2) +
    '\n' +
    JSON.stringify(validator.getLastError(), null, 2));
  }
  validateFunctions(filter.methods.include);
  validateFunctions(filter.methods.exclude);
  // Only a group naming no method family is refused. A method id that matches
  // nothing is not: an entry of another release must not stop a boot, and the
  // boot warns about it (`unknownFilterMethods`).
  function validateFunctions (methods: string[]): void {
    for (const m of methods) {
      if (isMethodAggregate(m)) isValidAggregate(m);
    }

    function isMethodAggregate (m: string): boolean {
      const parts = m.split('.');
      if (parts.length !== 2) return false;
      if (parts[1] !== 'all') return false;
      return true;
    }

    function isValidAggregate (m: string): boolean {
      const parts = m.split('.');
      for (let i = 0; i < ALL_METHODS.length; i++) {
        if (ALL_METHODS[i].startsWith(parts[0] + '.')) return true;
      }
      throw new Error('Invalid "audit:filter" configuration parameter: \n' +
        'invalid aggregate method provided: "' + m + '".\n' +
        JSON.stringify(filter, null, 2)
      );
    }
  }
}

/**
 * The entries of `methods.include` / `methods.exclude` that match no audited
 * method: never an error (an entry of another release must not stop a boot),
 * but the records the operator meant are not selected.
 */
function unknownFilterMethods (filter: AuditFilter | null | undefined): string[] {
  const entries: unknown[] = [filter?.methods?.include, filter?.methods?.exclude].flatMap((list) => Array.isArray(list) ? list : []);
  return [...new Set(entries.filter((m): m is string => typeof m === 'string'))].filter((m) => {
    // `admin-acts`: the administration acts (AuditFilter.ts ADMIN_ACTS).
    if (m === 'all' || m === 'admin-acts' || ALL_METHODS_MAP[m] === true) return false;
    const parts = m.split('.');
    const isAggregate = parts.length === 2 && parts[1] === 'all';
    return !(isAggregate && ALL_METHODS.some((known: string) => known.startsWith(parts[0] + '.')));
  });
}

export { eventForUser, eventWithoutUser, filter, unknownFilterMethods };
