/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [CMCROFF] relationship reach turned off on the accepting side, with a fake
 * mall.
 */

const assert = require('node:assert/strict');
const reachOff = require('../src/reachOff.ts');

const GRANT = {
  id: 'grant-1',
  type: 'app',
  clientData: { cmc: { role: 'counterparty', acceptEventId: 'acc-1', features: { reach: true } } },
};

function child (id, via = 'grant-1') {
  return { id, type: 'shared', clientData: { cmc: { role: 'reach-child', viaAccessId: via } } };
}

describe('[CMCROFF] cmc relationship reach off', () => {
  it('[RAS6C] a child inserted between the list read and the switch is deleted too; another grant\'s child stays', async () => {
    const stored = [GRANT, child('c-early'), child('c-other', 'grant-2')];
    const listReadBefore = stored.slice();
    const deleted = [];
    const mall = {
      accesses: {
        get: async () => stored.slice(),
        update: async () => {
          // a create that loaded the grant before the switch lands now
          stored.push(child('c-late'));
          return {};
        },
        delete: async (_u, { id }) => { deleted.push(id); },
        create: async () => ({}),
      },
    };
    const r = await reachOff.applyAcceptingSideReachOff('u1', GRANT, listReadBefore, { mall });
    assert.deepEqual(r.childrenNotDeleted, []);
    assert.equal(r.relistFailed, false);
    assert.deepEqual(deleted.sort(), ['c-early', 'c-late']);
  });

  it('[RAS6D] the accesses cannot be read again: the list read before is used, and the caller is told to fail the trigger (a child may be missed)', async () => {
    const deleted = [];
    const mall = {
      accesses: {
        get: async () => { throw new Error('down'); },
        update: async () => ({}),
        delete: async (_u, { id }) => { deleted.push(id); },
        create: async () => ({}),
      },
    };
    const r = await reachOff.applyAcceptingSideReachOff('u1', GRANT, [GRANT, child('c-early')], { mall });
    assert.deepEqual(r.childrenNotDeleted, []);
    assert.equal(r.relistFailed, true);
    assert.deepEqual(deleted, ['c-early']);
  });
});
