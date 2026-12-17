/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);

/**
 * The hidden stream regions table and its predicates (the API behaviour is
 * pinned by api-server's hidden-regions suite), the single-event read rule
 * built on it, and the change notifications.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const COMPONENTS_DIR = fileURLToPath(new URL('../../../', import.meta.url));

describe('[HDNU] hidden stream regions', () => {
  it('[HDN1] a region is its root and every id below it, whatever the local-store prefix; nothing else', () => {
    const { isHiddenStreamId, namesHiddenStream, hiddenRegionRoots } = require('../../src/streams/hiddenRegions.ts');
    assert.deepEqual([...hiddenRegionRoots()].sort(), [':_cmc:_internal', ':_delegation:_internal']);
    for (const id of [
      ':_cmc:_internal', ':_cmc:_internal:retries', ':_cmc:_internal:offer:abc',
      ':local::_cmc:_internal', ':local::local::_cmc:_internal:members',
      ':_delegation:_internal', ':_delegation:_internal:controlled', ':local::_delegation:_internal:delegates'
    ]) {
      assert.equal(isHiddenStreamId(id), true, id);
    }
    for (const id of [
      ':_cmc:_internalx', ':_cmc:_internal-other', ':_cmc:apps:a:_internal', ':_cmc:', ':_cmc:inbox',
      ':_delegation:', ':_delegation:_internalx', 'x:_cmc:_internal', ':account::_cmc:_internal',
      ':_cmc:_internal!', '', null, undefined, 42
    ]) {
      assert.equal(isHiddenStreamId(id), false, String(id));
    }
    // a stream query's do-not-expand marker is left out by namesHiddenStream only
    assert.equal(namesHiddenStream(':_cmc:_internal!'), true);
    assert.equal(namesHiddenStream(':_delegation:_internal:controlled!'), true);
    assert.equal(namesHiddenStream(':_cmc:inbox!'), false);
  });

  it('[HDN2] every HIDDEN_REGION a component exports is in the table', () => {
    const { HIDDEN_REGIONS } = require('../../src/streams/hiddenRegions.ts');
    const declaring = [];
    function walk (dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'test') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts') && /\bconst HIDDEN_REGION\b/.test(fs.readFileSync(full, 'utf8'))) declaring.push(full);
      }
    }
    for (const component of fs.readdirSync(COMPONENTS_DIR)) {
      const src = path.join(COMPONENTS_DIR, component, 'src');
      if (fs.existsSync(src)) walk(src);
    }
    assert.ok(declaring.length >= 2, 'the consent and delegation plugins declare a region: ' + JSON.stringify(declaring));
    for (const file of declaring) {
      const region = require(file).HIDDEN_REGION;
      assert.ok(region != null, file + ' exports HIDDEN_REGION');
      assert.ok(HIDDEN_REGIONS.includes(region), file + ': its region is not in the table');
    }
    assert.equal(new Set(HIDDEN_REGIONS.map((r) => r.root)).size, HIDDEN_REGIONS.length, 'one declaration per root');
  });

  it('[HDNH] the read exception: a capability access reads its own offer only, keyed on its server-set capability', () => {
    const { mayReadHidden, isHiddenFrom } = require('../../src/streams/hiddenRegions.ts');
    const capability = { clientData: { cmc: { kind: 'capability', capabilityId: 'capA' } } };
    assert.equal(mayReadHidden(capability, ':_cmc:_internal:offer:capA'), true);
    assert.equal(mayReadHidden(capability, ':local::_cmc:_internal:offer:capA'), true);
    assert.equal(isHiddenFrom(capability, ':_cmc:_internal:offer:capA'), false);
    for (const id of [':_cmc:_internal:offer:capB', ':_cmc:_internal:responses:capA', ':_cmc:_internal:retries',
      ':_cmc:_internal', ':_cmc:_internal:offer:capA:sub', ':_delegation:_internal:controlled']) {
      assert.equal(mayReadHidden(capability, id), false, id);
      assert.equal(isHiddenFrom(capability, id), true, id);
    }
    // not a capability, or no capability id: no exception
    for (const access of [
      { clientData: { cmc: { kind: 'counterparty', capabilityId: 'capA' } } },
      { clientData: { cmc: { capabilityId: 'capA' } } },
      { clientData: { cmc: { kind: 'capability', capabilityId: '' } } },
      { clientData: { cmc: { kind: 'capability', capabilityId: 'capA:x' } } },
      { clientData: {} }, {}, null, undefined
    ]) {
      assert.equal(mayReadHidden(access, ':_cmc:_internal:offer:capA'), false, JSON.stringify(access));
    }
    // outside every region there is nothing to except
    assert.equal(mayReadHidden(capability, 'diary'), false);
    assert.equal(isHiddenFrom(capability, 'diary'), false);
  });

  it('[HDNT] the write exception: a capability writes into its own responses stream only', () => {
    const { mayWriteHidden } = require('../../src/streams/hiddenRegions.ts');
    const capability = { clientData: { cmc: { kind: 'capability', capabilityId: 'capA' } } };
    assert.equal(mayWriteHidden(capability, ':_cmc:_internal:responses:capA'), true);
    assert.equal(mayWriteHidden(capability, ':local::_cmc:_internal:responses:capA'), true);
    for (const id of [':_cmc:_internal:responses:capB', ':_cmc:_internal:offer:capA', ':_cmc:_internal:retries',
      ':_cmc:_internal', ':_delegation:_internal:controlled', 'diary']) {
      assert.equal(mayWriteHidden(capability, id), false, id);
    }
    for (const access of [{ clientData: { cmc: { capabilityId: 'capA' } } }, { clientData: { cmc: { kind: 'counterparty', capabilityId: 'capA' } } }, {}, null]) {
      assert.equal(mayWriteHidden(access, ':_cmc:_internal:responses:capA'), false, JSON.stringify(access));
    }
  });

  it('[HDNI] single-event reads (attachments, previews, series, deletion records): a hidden event is refused to every access, the personal one included, but the capability\'s own offer', async () => {
    const { canReadEvent } = require('../../src/accesses/canReadEvent.ts');
    function stub ({ personal = false, clientData } = {}) {
      return {
        isPersonal: () => personal,
        canGetEventsOnStream: async () => true,
        isStreamForbiddenForReading: async () => false,
        getForcedStreamsGetEventsStreamIds: () => null,
        isStreamWithin: async () => false,
        clientData
      };
    }
    for (const streamIds of [[':_cmc:_internal:retries'], [':_delegation:_internal:controlled'], ['diary', ':_cmc:_internal'], [':local::_delegation:_internal']]) {
      assert.equal(await canReadEvent(stub({ personal: true }), { streamIds }), false, 'personal ' + streamIds);
      assert.equal(await canReadEvent(stub(), { streamIds }), false, 'app ' + streamIds);
    }
    assert.equal(await canReadEvent(stub({ personal: true }), { streamIds: ['diary'] }), true);
    const capability = stub({ clientData: { cmc: { kind: 'capability', capabilityId: 'capA' } } });
    assert.equal(await canReadEvent(capability, { streamIds: [':_cmc:_internal:offer:capA'] }), true);
    assert.equal(await canReadEvent(capability, { streamIds: [':_cmc:_internal:offer:capB'] }), false);
  });
});

describe('[HDNN] change notifications never name a hidden stream', () => {
  it('[HDNF] a scoped signal for an event or a stream of a hidden region is not delivered, whatever the prepared scope', () => {
    const { NotificationEngine } = require('../../src/notifications/NotificationEngine.ts');
    const engine = new NotificationEngine();
    const deliveries = [];
    // A scope prepared for an access that held a grant inside a region: its
    // stream set names the hidden stream.
    const hidden = ':_delegation:_internal:controlled';
    const subscriber = {
      id: 's1',
      scopes: [
        { key: 'ev', kind: 'events', query: { streams: [{ any: ['diary', hidden, ':_cmc:_internal:offer:capA'] }] } },
        { key: 'st', kind: 'streams', query: { streams: [{ any: ['diary', hidden, ':_cmc:_internal'] }] } }
      ],
      deliver: (keys) => deliveries.push(keys)
    };
    engine.register('hdnf', subscriber);
    try {
      engine.onSignal('hdnf', { kind: 'events', changeType: 'change', event: { id: 'e1', streamIds: [hidden], type: 'note/txt' } });
      engine.onSignal('hdnf', { kind: 'events', changeType: 'change', event: { id: 'e2', streamIds: ['diary'], type: 'note/txt' }, previous: { id: 'e2', streamIds: [hidden] } });
      engine.onSignal('hdnf', { kind: 'events', changeType: 'change', bulk: true, event: { streamIds: [':_cmc:_internal:offer:capA'] } });
      engine.onSignal('hdnf', { kind: 'streams', changeType: 'create', stream: { id: ':_cmc:_internal:offer:capB', parentId: ':_cmc:_internal' } });
      engine.onSignal('hdnf', { kind: 'streams', changeType: 'update', stream: { id: hidden, parentId: ':_delegation:_internal' } });
      assert.deepEqual(deliveries, []);
      // control: the same scopes are told of a plain change
      engine.onSignal('hdnf', { kind: 'events', changeType: 'change', event: { id: 'e3', streamIds: ['diary'], type: 'note/txt' } });
      engine.onSignal('hdnf', { kind: 'streams', changeType: 'create', stream: { id: 'diary-2', parentId: 'diary' } });
      assert.deepEqual(deliveries, [['ev'], ['st']]);
    } finally {
      engine.unregister('hdnf', subscriber);
    }
  });
});
