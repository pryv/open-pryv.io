/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Content-query conformance data, shared by the engine SQL tests: documents
 * covering scalars, nesting, JSON types and tricky strings, and conditions
 * whose results the reference matcher defines.
 */

export const FIXTURES = [
  { drug: { label: 'Progesterone', codes: { atc: 'G03DA04', snomed: '126109000' } }, taken: true, scope: 2 },
  { drug: { label: 'Aspirin', codes: { atc: 'B01AC06' } }, taken: false },
  { drug: { label: "O'Hara's mix _%", codes: { atc: 'G03DA99' } }, taken: 1, scope: 2.5 },
  { taken: 'true', scope: '2', 'ehr-sync:v2': { externalId: 'obs-78421' } },
  { related: { ckPDF01abc: 'derived-from' }, scope: null },
  14.2,
  'G03DA04',
  true,
  null,
  { scope: 14 },
  { drug: { codes: ['G03DA04'] } },
  undefined // event without the field at all
];

export const CONDITION_CATALOGUE = [
  { path: 'drug.codes.atc', eq: 'G03DA04' },
  { path: 'taken', eq: true },
  { path: 'taken', eq: 1 },
  { path: 'taken', eq: 'true' },
  { path: 'taken', neq: true },
  { path: 'scope', eq: 2 },
  { path: 'scope', eq: '2' },
  { path: 'drug.codes.atc', in: ['G03DA04', 'B01AC06'] },
  { path: 'taken', in: [true, 'true'] },
  { path: 'scope', in: [2, 2.5] },
  { path: 'related.ckPDF01abc', exists: true },
  { path: 'scope', exists: true },
  { path: 'scope', exists: false },
  { path: 'drug.codes', exists: true },
  { path: 'scope', gt: 2 },
  { path: 'scope', gte: 2 },
  { path: 'scope', lt: 2.5 },
  { path: 'scope', lte: 14 },
  { path: 'drug.codes.atc', prefix: 'G03DA' },
  { path: 'drug.label', prefix: "O'Hara" },
  { path: 'drug.label', prefix: 'O_' }, // literal underscore: must not act as wildcard
  { path: '$', eq: 'G03DA04' },
  { path: '$', eq: true },
  { path: '$', gte: 12 },
  { path: '$', exists: true },
  { path: '$', exists: false },
  { path: '$', prefix: 'G03' },
  { path: 'ehr-sync:v2.externalId', eq: 'obs-78421' },
  { path: 'drug.codes', eq: 'G03DA04' } // array value: scalar ops must not match
];
