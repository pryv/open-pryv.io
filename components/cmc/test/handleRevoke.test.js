/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — handleRevoke tests.
 *
 * [CMCHR] covers consent/revoke-cmc handling: acceptance-time teardown
 * (LOCAL accesses.delete + peer notify — the peer's own half is not
 * deleted by us; the receiving side skips peer-delivered revokes),
 * explicit accessId targeting, and failure paths.
 */

const assert = require('node:assert/strict');
const {
  handleRevoke,
  parseChatsOrCollectorsStreamId,
  findCounterpartyAccess,
  findPairedDataGrant,
} = require('../src/handleRevoke.ts');
const { assertOutboundUrl, fakeUpdateWithMerge } = require('./_fake-assertions.cjs');
const { openedContent } = require('./_seal.js');

function fakeMall (accesses) {
  const calls = { deleted: [], gets: 0 };
  return {
    calls,
    accesses: {
      async get () { calls.gets += 1; return accesses; },
      async delete (userId, params) { calls.deleted.push({ userId, ...params }); },
    },
  };
}

function fakeFetch (responses) {
  const calls = [];
  let idx = 0;
  return {
    fetch (url, init) {
      assertOutboundUrl(url, init);
      calls.push({ url, init });
      const spec = Array.isArray(responses) ? responses[idx++] : responses;
      if (spec instanceof Error) return Promise.reject(spec);
      return Promise.resolve({
        status: spec.status,
        headers: { get: (name) => spec.headers?.[name.toLowerCase()] ?? null },
        ok: spec.status >= 200 && spec.status < 300,
        async json () { return spec.body; },
        async text () { return JSON.stringify(spec.body); },
      });
    },
    calls,
  };
}

// The live request's access, as dispatch hands it over: allowed to delete
// the relationship accesses these tests revoke (a personal token's verdict).
const CAN_DELETE = { canDeleteAccess: () => true };

const SELF = { username: 'alice', host: 'example.com' };
const PEER = { username: 'provider-a', host: 'provider.example.org' };

const COUNTERPARTY_ACCESS = {
  id: 'acc-counterparty',
  type: 'shared',
  clientData: {
    cmc: {
      role: 'counterparty',
      appCode: 'my-app',
      peerAccessId: 'acc-data-grant',
      counterparty: {
        username: 'provider-a',
        host: 'provider.example.org',
        apiEndpoint: 'https://peer-tok@provider.example.org/',
      },
    },
  },
};

const DATA_GRANT_ACCESS = {
  id: 'acc-data-grant',
  type: 'shared',
  clientData: {
    cmc: {
      role: 'data-grant',
      appCode: 'my-app',
      counterparty: {
        username: 'provider-a',
        host: 'provider.example.org',
      },
    },
  },
};

describe('[CMCHR] cmc/handleRevoke', () => {
  describe('[CMCHR-P] parseChatsOrCollectorsStreamId', () => {
    it('[HR01] parses chats streams', () => {
      const r = parseChatsOrCollectorsStreamId(':_cmc:apps:my-app:chats:provider-a--provider-example-org');
      assert.equal(r.appCode, 'my-app');
      assert.equal(r.counterparty.username, 'provider-a');
      assert.equal(r.counterparty.hostSlug, 'provider-example-org');
    });
    it('[HR02] parses collectors streams', () => {
      const r = parseChatsOrCollectorsStreamId(':_cmc:apps:my-app:collectors:provider-a--provider-example-org');
      assert.equal(r.appCode, 'my-app');
    });
    it('[HR03] parses nested path', () => {
      const r = parseChatsOrCollectorsStreamId(':_cmc:apps:my-app:campaign-2026:chats:provider-a--provider-example-org');
      assert.equal(r.appCode, 'my-app');
    });
    it('[HR04] returns null for non-chats / non-collectors streams', () => {
      assert.equal(parseChatsOrCollectorsStreamId(':_cmc:inbox'), null);
      assert.equal(parseChatsOrCollectorsStreamId(':_cmc:apps:my-app'), null);
    });
  });

  describe('[CMCHR-LU] access lookup helpers', () => {
    it('[HR05] findCounterpartyAccess matches by username + host + appCode', () => {
      const r = findCounterpartyAccess([COUNTERPARTY_ACCESS], PEER, 'my-app');
      assert.equal(r?.id, 'acc-counterparty');
    });
    it('[HR06] findCounterpartyAccess rejects wrong appCode', () => {
      const r = findCounterpartyAccess([COUNTERPARTY_ACCESS], PEER, 'different-app');
      assert.equal(r, null);
    });
    it('[HR07] findPairedDataGrant follows the peerAccessId pointer first', () => {
      const r = findPairedDataGrant(
        [COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS],
        COUNTERPARTY_ACCESS, PEER, 'my-app'
      );
      assert.equal(r?.id, 'acc-data-grant');
    });
    it('[HR08] findPairedDataGrant falls back to counterparty-tuple match', () => {
      const cpAccess = {
        ...COUNTERPARTY_ACCESS,
        clientData: {
          cmc: { ...COUNTERPARTY_ACCESS.clientData.cmc, peerAccessId: undefined },
        }
      };
      const r = findPairedDataGrant([cpAccess, DATA_GRANT_ACCESS], cpAccess, PEER, 'my-app');
      assert.equal(r?.id, 'acc-data-grant');
    });
  });

  describe('[CMCHR-OK] handleRevoke acceptance-time happy path', () => {
    it('[HR09] deletes both accesses + notifies peer when trigger is on a chats stream', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          id: 'evt-revoke',
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          // reason mirrors a REAL trigger: localizable map (a plain
          // string would have been rejected by validateRevoke upstream).
          content: { reason: { en: 'study ended' } },
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.equal(r.peerNotified, true);
      assert.deepEqual(r.deletedAccessIds.sort(), ['acc-counterparty', 'acc-data-grant'].sort());
      // Outbound POST: revoke notification to peer
      assert.equal(calls.length, 1);
      const sent = JSON.parse(calls[0].init.body);
      assert.equal(sent.type, 'consent/revoke-cmc');
      assert.deepEqual(sent.streamIds, [':_cmc:inbox']);
      assert.deepEqual(sent.content.from, SELF);
      assert.deepEqual(sent.content.reason, { en: 'study ended' });
      // The peer's validateRevoke REQUIRES content.accessId — without it
      // the receiving side 400s the inbox write and the revocation is
      // never observable there. Pin the id + schema-validity.
      assert.equal(sent.content.accessId, 'acc-counterparty');
      assert.equal(sent.content.appCode, 'my-app');
      const v = require('../src/validators.ts').validateRevoke(sent.content);
      assert.equal(v.valid, true, 'peer-side validateRevoke must accept the payload: ' + JSON.stringify(v.errors));
    });

    it('[HR10] runs even if data-grant is missing (only counterparty access deleted)', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS]); // no data-grant
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.deepEqual(r.deletedAccessIds, ['acc-counterparty']);
    });

    it('[HR11] still returns ok=true when peer delivery fails (local revoke is authoritative)', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch } = fakeFetch({ status: 503, body: { error: 'down' } });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.equal(r.peerNotified, false);
      assert.deepEqual(r.deletedAccessIds.sort(), ['acc-counterparty', 'acc-data-grant'].sort());
    });

    it('[HR-AUTH-PT] passes when triggerAccess is personal (canDeleteAccess → true)', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const triggerAccess = { canDeleteAccess: () => true };
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { mall, fetch, triggerAccess },
      });
      assert.equal(r.ok, true);
      assert.deepEqual(r.deletedAccessIds.sort(), ['acc-counterparty', 'acc-data-grant'].sort());
    });

    it('[HR-AUTH-SELF] passes when triggerAccess can self-revoke the target', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch } = fakeFetch({ status: 201, body: {} });
      // Sim a shared token that IS the data-grant access self-revoking:
      // canDeleteAccess({id: acc-data-grant, ...}) → true.
      const triggerAccess = {
        canDeleteAccess: (target) => target.id === 'acc-data-grant' || target.id === 'acc-counterparty',
      };
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { mall, fetch, triggerAccess },
      });
      assert.equal(r.ok, true);
    });

    it('[HR-AUTH-NO] rejects with cmc-revoke-forbidden when triggerAccess cannot delete the data-grant', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const triggerAccess = { canDeleteAccess: () => false };
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { mall, fetch, triggerAccess },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-revoke-forbidden');
      // No outbound delivery + no deletes when the permission check fails.
      assert.equal(calls.length, 0);
    });

    it('[HR-AUTH-PARTIAL] rejects when the counterparty access cannot be deleted (data-grant ok, counterparty no)', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const triggerAccess = {
        canDeleteAccess: (target) => target.id === 'acc-data-grant',
      };
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { mall, fetch, triggerAccess },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-revoke-forbidden');
      // Both checks happen before any delete or outbound; nothing fired.
      assert.equal(calls.length, 0);
    });

    it('[HR-AUTH-NONE] fails closed when there is no writer to judge (no triggerAccess, no createdBy)', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      // A dispatch without the live request (retry replay) used to skip the
      // check entirely; it now refuses when the writer cannot be resolved.
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-revoke-forbidden');
      assert.equal(calls.length, 0);
      assert.deepEqual(mall.calls.deleted, []);
    });

    describe('[HRRP] a replay (no live request) judges the writer named by createdBy', () => {
      const PERSONAL_ROW = { id: 'acc-personal', type: 'personal', name: 'p' };
      const APP_ROW = { id: 'acc-app', type: 'app', name: 'a', permissions: [{ streamId: ':_cmc:apps:my-app', level: 'manage' }] };
      const TRIGGER = (createdBy) => ({
        type: 'consent/revoke-cmc',
        streamIds: [':_cmc:apps:my-app'],
        content: { accessId: 'acc-counterparty' },
        ...(createdBy != null ? { createdBy } : {}),
      });
      // canDeleteAccess as AccessLogic decides it for these rows.
      const built = [];
      const accessLogicFor = (userId, row) => {
        built.push({ userId, id: row.id });
        return {
          canDeleteAccess: async (target) => row.type === 'personal' ||
            (row.type === 'app' && target.type === 'shared' && String(target.createdBy ?? '').split(' ')[0] === row.id),
        };
      };
      const retryContext = { attempts: 1, lastFailureReason: 'cmc-dispatch-self-identity-failed', lastFailureDetail: null };

      it('[HRRP1] an app writer that did not create the relationship access is refused; an unknown writer too', async () => {
        for (const createdBy of ['acc-app', 'acc-app caller-x', 'acc-gone', 'system']) {
          const mall = fakeMall([{ ...COUNTERPARTY_ACCESS, createdBy: 'system' }, PERSONAL_ROW, APP_ROW]);
          const { fetch, calls } = fakeFetch({ status: 201, body: {} });
          const r = await handleRevoke({
            userId: 'u1',
            triggerEvent: TRIGGER(createdBy),
            selfIdentity: SELF,
            deps: { mall, fetch, retryContext, accessLogicFor },
          });
          assert.equal(r.ok, false, createdBy);
          assert.equal(r.reason, 'cmc-revoke-forbidden', createdBy);
          assert.equal(calls.length, 0, createdBy);
          assert.deepEqual(mall.calls.deleted, [], createdBy);
        }
      });

      it('[HRRP2] the personal access as writer (caller id suffix included) passes, judged on its stored row', async () => {
        built.length = 0;
        const mall = fakeMall([COUNTERPARTY_ACCESS, PERSONAL_ROW, APP_ROW]);
        const { fetch } = fakeFetch({ status: 201, body: {} });
        const r = await handleRevoke({
          userId: 'u1',
          triggerEvent: TRIGGER('acc-personal my-caller'),
          selfIdentity: SELF,
          deps: { mall, fetch, retryContext, accessLogicFor },
        });
        assert.equal(r.ok, true, JSON.stringify(r));
        assert.ok(mall.calls.deleted.some((d) => d.id === 'acc-counterparty'));
        assert.deepEqual(built, [{ userId: 'u1', id: 'acc-personal' }]);
      });

      it('[HRRP3] without an injected factory the writer is judged by AccessLogic itself', async () => {
        const mall = fakeMall([COUNTERPARTY_ACCESS, PERSONAL_ROW]);
        const { fetch } = fakeFetch({ status: 201, body: {} });
        const r = await handleRevoke({
          userId: 'u1',
          triggerEvent: TRIGGER('acc-personal'),
          selfIdentity: SELF,
          deps: { mall, fetch, retryContext },
        });
        assert.equal(r.ok, true, JSON.stringify(r));
      });

      // The production judge (no injected factory): AccessLogic built from the
      // stored writer row, its permissions loaded.
      describe('[HRRPD] the default judge', () => {
        before(async () => {
          require('test-helpers/src/api-server-tests-config.ts');
          await require('business/src/system-streams/index.ts').init();
        });
        async function replay (rows, createdBy) {
          const mall = fakeMall(rows);
          const { fetch, calls } = fakeFetch({ status: 201, body: {} });
          const r = await handleRevoke({
            userId: 'u1',
            triggerEvent: TRIGGER(createdBy),
            selfIdentity: SELF,
            deps: { mall, fetch, retryContext },
          });
          return { r, mall, calls };
        }
        const SYSTEM_TARGET = { ...COUNTERPARTY_ACCESS, createdBy: 'system' };

        it('[HRRP4] an app writer, the relationship access created by the system: refused, nothing deleted, no delivery', async () => {
          const { r, mall, calls } = await replay([SYSTEM_TARGET, APP_ROW], 'acc-app');
          assert.equal(r.ok, false);
          assert.equal(r.reason, 'cmc-revoke-forbidden');
          assert.deepEqual(mall.calls.deleted, []);
          assert.equal(calls.length, 0);
        });

        it('[HRRP5] a shared writer (not the target itself): refused', async () => {
          const SHARED_ROW = { id: 'acc-shared', type: 'shared', name: 's', permissions: [{ streamId: ':_cmc:apps:my-app', level: 'contribute' }] };
          const { r, mall } = await replay([{ ...COUNTERPARTY_ACCESS, createdBy: 'acc-shared' }, SHARED_ROW], 'acc-shared');
          assert.equal(r.reason, 'cmc-revoke-forbidden');
          assert.deepEqual(mall.calls.deleted, []);
        });

        it('[HRRP6] an app writer that created the relationship access (caller id suffix): passes', async () => {
          const { r, mall } = await replay([{ ...COUNTERPARTY_ACCESS, createdBy: 'acc-app caller-x' }, APP_ROW], 'acc-app');
          assert.equal(r.ok, true, JSON.stringify(r));
          assert.ok(mall.calls.deleted.some((d) => d.id === 'acc-counterparty'));
        });

        it('[HRRP7] the relationship access revoking itself: allowed by default, refused under selfRevoke forbidden (permissions loaded)', async () => {
          const SELF_TARGET = { ...COUNTERPARTY_ACCESS, createdBy: 'system', permissions: [{ streamId: ':_cmc:apps:my-app', level: 'contribute' }] };
          const allowed = await replay([SELF_TARGET], 'acc-counterparty');
          assert.equal(allowed.r.ok, true, JSON.stringify(allowed.r));
          const forbidden = { ...SELF_TARGET, permissions: [...SELF_TARGET.permissions, { feature: 'selfRevoke', setting: 'forbidden' }] };
          const refused = await replay([forbidden], 'acc-counterparty');
          assert.equal(refused.r.reason, 'cmc-revoke-forbidden');
          assert.deepEqual(refused.mall.calls.deleted, []);
        });

        it('[HRRP8] a writer that expired since the write: refused, even one that created the access', async () => {
          const expired = { ...APP_ROW, expires: Date.now() / 1000 - 60 };
          const { r, mall } = await replay([{ ...COUNTERPARTY_ACCESS, createdBy: 'acc-app' }, expired], 'acc-app');
          assert.equal(r.reason, 'cmc-revoke-forbidden');
          assert.deepEqual(mall.calls.deleted, []);
        });
      });
    });

    describe('[HRAP] an app access holding the relationship\'s scope may end it', () => {
      const SCOPE = ':_cmc:apps:my-app:study';
      const BACK_CHANNEL = {
        id: 'acc-bc',
        type: 'shared',
        createdBy: 'system',
        clientData: { cmc: { role: 'counterparty', appCode: 'my-app', scopeStreamId: SCOPE, capabilityId: null, counterparty: { ...PEER, apiEndpoint: 'https://provider.example.org/' } } },
        peerEndpoints: { counterparty: 'https://peer-tok@provider.example.org/' },
      };
      const MEMBERSHIP = { ...BACK_CHANNEL, id: 'acc-mb', clientData: { cmc: { ...BACK_CHANNEL.clientData.cmc, role: 'member' } } };
      // A writer as AccessLogic answers: an app or shared access, its level per stream.
      const writer = (type, levels) => ({
        canDeleteAccess: async () => false,
        isApp: () => type === 'app',
        canUpdateEventsOnStream: async (s) => ['contribute', 'manage'].includes(levels[s]),
      });
      async function revoke (target, triggerAccess) {
        const mall = fakeMall([target]);
        const { fetch, calls } = fakeFetch({ status: 201, body: {} });
        const r = await handleRevoke({
          userId: 'u1',
          triggerEvent: { id: 'rev', type: 'consent/revoke-cmc', streamIds: [SCOPE], content: { accessId: target.id } },
          selfIdentity: SELF,
          deps: { mall, fetch, triggerAccess },
        });
        return { r, mall, calls };
      }

      it('[HRAP1] an app with contribute on the back-channel\'s scope leaves: deleted, the peer told', async () => {
        for (const level of ['contribute', 'manage']) {
          const { r, mall, calls } = await revoke(BACK_CHANNEL, writer('app', { [SCOPE]: level }));
          assert.equal(r.ok, true, JSON.stringify(r));
          assert.deepEqual(mall.calls.deleted.map((d) => d.id), ['acc-bc']);
          assert.equal(r.peerNotified, true);
          assert.equal(calls.length, 1);
        }
      });

      it('[HRAP2] an app with another scope, read or create-only on it: refused, nothing deleted', async () => {
        for (const levels of [{ ':_cmc:apps:my-app:other': 'manage' }, { [SCOPE]: 'read' }, { [SCOPE]: 'create-only' }]) {
          const { r, mall, calls } = await revoke(BACK_CHANNEL, writer('app', levels));
          assert.equal(r.reason, 'cmc-revoke-forbidden', JSON.stringify(levels));
          assert.deepEqual(mall.calls.deleted, []);
          assert.equal(calls.length, 0);
        }
      });

      it('[HRAP3] a shared access (a membership) with contribute on the scope: refused', async () => {
        const { r, mall } = await revoke(BACK_CHANNEL, writer('shared', { [SCOPE]: 'contribute' }));
        assert.equal(r.reason, 'cmc-revoke-forbidden');
        assert.deepEqual(mall.calls.deleted, []);
      });

      it('[HRAP4] an app cannot revoke a member-role access, even holding its scope; the write gate says the same', async () => {
        const app = writer('app', { [SCOPE]: 'manage' });
        const { r, mall } = await revoke(MEMBERSHIP, app);
        assert.equal(r.reason, 'cmc-revoke-forbidden');
        assert.deepEqual(mall.calls.deleted, []);
        const { mayRevokeRelationship } = require('../src/handleRevoke.ts');
        assert.equal(await mayRevokeRelationship(app, MEMBERSHIP), false);
        assert.equal(await mayRevokeRelationship(app, BACK_CHANNEL), true);
        assert.equal(await mayRevokeRelationship(app, { ...BACK_CHANNEL, clientData: { cmc: { role: 'counterparty' } } }), false, 'no scope: refused');
        assert.equal(await mayRevokeRelationship(null, BACK_CHANNEL), false);
        const { createCmcRevokeAccessGateHook } = require('../src/cmcAcceptAccessGate.ts');
        const gate = createCmcRevokeAccessGateHook({
          errors: { forbidden: (message, data) => Object.assign(new Error(message), { data }) },
          mall: { accesses: { async get () { return [BACK_CHANNEL, MEMBERSHIP]; } } },
        });
        const at = (accessId, access) => new Promise((resolve) => gate({ user: { id: 'u1' }, access, newEvent: { type: 'consent/revoke-cmc', streamIds: [SCOPE], content: { accessId } } }, {}, {}, resolve));
        assert.equal(await at('acc-bc', app), undefined, 'the gate admits the app holding the scope');
        assert.equal((await at('acc-mb', app))?.data?.id, 'cmc-revoke-forbidden');
        assert.equal((await at('acc-bc', writer('app', { [SCOPE]: 'create-only' })))?.data?.id, 'cmc-revoke-forbidden');
        assert.equal((await at('acc-bc', writer('shared', { [SCOPE]: 'contribute' })))?.data?.id, 'cmc-revoke-forbidden');
      });
    });

    it('[HR12] from-collectors-stream routes the same way', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:collectors:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.equal(calls.length, 1);
    });
  });

  describe('[CMCHR-DL] delivery outcome is reported, never assumed', () => {
    // The bug this pins: an undeliverable revoke used to be reported as a
    // plain success (`ok: true`, trigger status 'completed'), so a caller
    // polling the trigger believed the counterparty had been told when it
    // never was. `ok` covers the LOCAL teardown — which is authoritative
    // and must stay ok:true — while peerNotified/deliveryFailure carry
    // whether the other side actually learned of it.

    const NO_ENDPOINT_ACCESS = {
      id: 'acc-counterparty',
      type: 'shared',
      clientData: {
        cmc: {
          role: 'counterparty',
          appCode: 'my-app',
          // Handshake never completed → no endpoint was ever stored.
          counterparty: { username: 'provider-a', host: 'provider.example.org' },
        },
      },
    };

    it('[HR21] no peer endpoint: local teardown still succeeds, but peerNotified=false with a distinct reason', async () => {
      const mall = fakeMall([NO_ENDPOINT_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: { accessId: 'acc-counterparty' },
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, true, 'local revocation happened and is authoritative');
      assert.ok(r.deletedAccessIds.includes('acc-counterparty'));
      assert.equal(r.peerNotified, false);
      assert.equal(r.deliveryFailure?.reason, 'cmc-revoke-no-peer-endpoint');
      assert.equal(calls.length, 0, 'no endpoint means no outbound attempt at all');
    });

    it('[HR22] transient 5xx is retried and reported delivered when a later attempt lands', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch, calls } = fakeFetch([
        { status: 503, body: {} },
        { status: 201, body: {} },
      ]);
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(calls.length, 2);
      assert.equal(r.peerNotified, true);
      assert.equal(r.deliveryFailure, undefined);
    });

    it('[HR23] persistent failure reports peerNotified=false + a reason (not a silent success)', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch } = fakeFetch({ status: 503, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.equal(r.peerNotified, false);
      assert.ok(r.deliveryFailure?.reason, 'the caller must be able to see WHY the peer was not told');
      assert.equal(r.deliveryFailure?.status, 503);
    });

    it('[HR24] a 4xx is not retried — resending a rejected payload cannot help', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 400, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(calls.length, 1);
      assert.equal(r.peerNotified, false);
    });

    function mallWithQueue (accesses) {
      const mall = fakeMall(accesses);
      mall.calls.eventsCreated = [];
      mall.events = { async create (userId, params) { mall.calls.eventsCreated.push(params); return { id: 'r-1', ...params }; } };
      return mall;
    }
    const TRIGGER = { id: 'rv-9', type: 'consent/revoke-cmc', streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'], content: {} };

    it('[HR25] a peer still down after the in-request attempts gets the notice queued for the retry loop, endpoint and body included; the trigger says so', async () => {
      const mall = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch, calls } = fakeFetch(new Error('ECONNREFUSED'));
      const r = await handleRevoke({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: SELF, deps: { triggerAccess: CAN_DELETE, mall, fetch, enqueueRetries: true } });
      assert.equal(r.ok, true);
      assert.equal(calls.length, 3, 'the in-request attempts first');
      assert.equal(r.peerNotified, false);
      assert.equal(r.deliveryQueued, true);
      assert.equal(mall.calls.eventsCreated.length, 1);
      const q = mall.calls.eventsCreated[0];
      assert.deepEqual(q.streamIds, [':_cmc:_internal:retries']);
      assert.notEqual(q.content.delivery.apiEndpoint, COUNTERPARTY_ACCESS.clientData.cmc.counterparty.apiEndpoint, 'stored sealed');
      const qc = openedContent('u1', q);
      assert.equal(qc.delivery.apiEndpoint, COUNTERPARTY_ACCESS.clientData.cmc.counterparty.apiEndpoint);
      assert.equal(qc.delivery.path, 'events');
      assert.deepEqual(qc.delivery.body.streamIds, [':_cmc:inbox']);
      assert.equal(qc.delivery.body.type, 'consent/revoke-cmc');
      assert.equal(qc.delivery.body.content.accessId, COUNTERPARTY_ACCESS.id);
      assert.equal(q.content.originalEventId, 'rv-9');
      assert.equal(q.content.status, 'pending');
      assert.ok(mall.calls.deleted.some((d) => d.id === COUNTERPARTY_ACCESS.id), 'the local teardown is done regardless');
    });

    it('[HR26] nothing is queued for a 4xx (the peer answered), nor when the retry loop is off or the wiring says nothing; a loop re-dispatch still queues', async () => {
      let mall = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      let r = await handleRevoke({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: SELF, deps: { triggerAccess: CAN_DELETE, mall, fetch: fakeFetch({ status: 400, body: {} }).fetch, enqueueRetries: true } });
      assert.equal(r.deliveryQueued, undefined);
      assert.equal(mall.calls.eventsCreated.length, 0);

      for (const enqueueRetries of [false, undefined]) {
        mall = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
        r = await handleRevoke({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: SELF, deps: { triggerAccess: CAN_DELETE, mall, fetch: fakeFetch({ status: 503, body: {} }).fetch, enqueueRetries } });
        assert.equal(r.deliveryQueued, undefined);
        assert.equal(r.deliveryFailure?.status, 503, 'still reported');
        assert.equal(mall.calls.eventsCreated.length, 0, 'enqueueRetries ' + enqueueRetries);
      }

      mall = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      r = await handleRevoke({
        userId: 'u1',
        triggerEvent: TRIGGER,
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch: fakeFetch({ status: 503, body: {} }).fetch, enqueueRetries: false, retryContext: { attempts: 2, lastFailureReason: 'cmc-revoke-delete-failed', lastFailureDetail: { accessIds: ['x'], peerNotified: false } } },
      });
      assert.equal(r.deliveryQueued, true);
      assert.equal(mall.calls.eventsCreated.length, 1);
    });

    it('[CRL24] a 429 or 408 ends the in-request round at once and queues the notice no earlier than its Retry-After; a 403 queues nothing', async () => {
      for (const status of [429, 408]) {
        const mall = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
        const { fetch, calls } = fakeFetch({ status, body: {}, headers: { 'retry-after': '600' } });
        const before = Date.now();
        const r = await handleRevoke({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: SELF, deps: { triggerAccess: CAN_DELETE, mall, fetch, enqueueRetries: true } });
        assert.equal(r.ok, true);
        assert.equal(calls.length, 1, 'no in-request hammering of a peer that asked to wait');
        assert.equal(r.peerNotified, false);
        assert.equal(r.deliveryQueued, true, String(status));
        const q = mall.calls.eventsCreated[0];
        assert.equal(q.content.lastFailureReason, 'http-retry-later');
        assert.deepEqual(q.content.lastFailureDetail, { status, retryAfterMs: 600_000 });
        assert.ok(q.content.nextAttemptAfter >= before + 600_000, 'the Retry-After is the earliest next attempt');
      }
      const mall = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const r = await handleRevoke({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: SELF, deps: { triggerAccess: CAN_DELETE, mall, fetch: fakeFetch({ status: 403, body: {} }).fetch, enqueueRetries: true } });
      assert.equal(r.deliveryQueued, undefined);
      assert.equal(mall.calls.eventsCreated.length, 0);
    });

    it('[CRL31] a 403 invalid-access-token (the peer revoked first) reports the peer as told, with no delivery failure and nothing queued', async () => {
      const mall = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 403, body: { error: { id: 'invalid-access-token' } } });
      const r = await handleRevoke({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: SELF, deps: { triggerAccess: CAN_DELETE, mall, fetch, enqueueRetries: true } });
      assert.equal(r.ok, true);
      assert.equal(calls.length, 1);
      assert.equal(r.peerNotified, true);
      assert.equal(r.peerDeliveryStatus, 403);
      assert.equal(r.deliveryFailure, undefined);
      assert.equal(r.deliveryQueued, undefined);
      assert.equal(mall.calls.eventsCreated.length, 0);
      assert.ok(mall.calls.deleted.some((d) => d.id === COUNTERPARTY_ACCESS.id), 'the local teardown is done');
    });

    it('[CRL28] a 503 naming a Retry-After ends the in-request round and queues the notice no earlier than it; a bare 503 is retried in-request as before', async () => {
      const mall = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 503, body: {}, headers: { 'retry-after': '600' } });
      const before = Date.now();
      const r = await handleRevoke({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: SELF, deps: { triggerAccess: CAN_DELETE, mall, fetch, enqueueRetries: true } });
      assert.equal(r.ok, true);
      assert.equal(calls.length, 1, 'a peer in maintenance is not called again within the request');
      assert.equal(r.deliveryQueued, true);
      const q = mall.calls.eventsCreated[0];
      assert.equal(q.content.lastFailureReason, 'http-5xx');
      assert.deepEqual(q.content.lastFailureDetail, { status: 503, retryAfterMs: 600_000 });
      assert.ok(q.content.nextAttemptAfter >= before + 600_000, 'the Retry-After is the earliest next attempt');

      const mall2 = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const bare = fakeFetch({ status: 503, body: {} });
      const r2 = await handleRevoke({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: SELF, deps: { triggerAccess: CAN_DELETE, mall: mall2, fetch: bare.fetch, enqueueRetries: true } });
      assert.equal(r2.deliveryQueued, true);
      assert.ok(bare.calls.length > 1, 'a bare 503 keeps the in-request retries');
      assert.deepEqual(mall2.calls.eventsCreated[0].content.lastFailureDetail, { status: 503 });
    });

    it('[HR41] a refused destination is tried once and never queued, even with the retry loop on', async () => {
      const mall = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const refusal = Object.assign(new Error("peer call refused: address, host '10.0.0.1'"), { code: 'EPEERREFUSED', kind: 'address', host: '10.0.0.1' });
      const { fetch, calls } = fakeFetch(refusal);
      const r = await handleRevoke({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: SELF, deps: { triggerAccess: CAN_DELETE, mall, fetch, enqueueRetries: true } });
      assert.equal(r.ok, true);
      assert.equal(calls.length, 1);
      assert.equal(r.peerNotified, false);
      assert.equal(r.deliveryFailure?.reason, 'refused');
      assert.equal(r.deliveryQueued, undefined);
      assert.equal(mall.calls.eventsCreated.length, 0, 'no retry record (it would hold the peer token)');
    });

    it('[HR40] a queue write that fails is reported as a lost notice, never thrown', async () => {
      const mall = mallWithQueue([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      mall.events.create = async () => { throw new Error('disk full'); };
      const errors = [];
      const r = await handleRevoke({ userId: 'u1', triggerEvent: TRIGGER, selfIdentity: SELF, deps: { triggerAccess: CAN_DELETE, mall, fetch: fakeFetch({ status: 503, body: {} }).fetch, enqueueRetries: true, logger: { error: (m) => errors.push(m), warn () {}, debug () {}, info () {} } } });
      assert.equal(r.ok, true);
      assert.equal(r.deliveryQueued, undefined);
      assert.ok(errors.some((m) => m.includes('could not be queued')));
    });
  });

  describe('[CMCHR-ID] explicit content.accessId targeting', () => {
    // A second relationship to the SAME counterparty (another study
    // under the same app) — the tuple match alone cannot tell them
    // apart, the explicit id must.
    const SECOND_COUNTERPARTY_ACCESS = {
      id: 'acc-counterparty-2',
      type: 'shared',
      clientData: {
        cmc: {
          role: 'counterparty',
          appCode: 'my-app',
          counterparty: {
            username: 'provider-a',
            host: 'provider.example.org',
            apiEndpoint: 'https://peer-tok-2@provider.example.org/',
          },
        },
      },
    };

    it('[HR18] content.accessId selects the exact relationship among several to the same counterparty', async () => {
      const mall = fakeMall([COUNTERPARTY_ACCESS, SECOND_COUNTERPARTY_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: { accessId: 'acc-counterparty-2' },
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, true);
      // The SECOND access (the explicit target) is torn down — not the
      // first tuple match.
      assert.ok(r.deletedAccessIds.includes('acc-counterparty-2'));
      assert.ok(!r.deletedAccessIds.includes('acc-counterparty'));
      const sent = JSON.parse(calls[0].init.body);
      assert.equal(sent.content.accessId, 'acc-counterparty-2');
    });

    it('[HR19] unresolvable content.accessId fails without falling back to the tuple match', async () => {
      // Duplicate-revoke safety: after a raw accesses.delete removed the
      // target, a fallback would tear down a DIFFERENT relationship to
      // the same counterparty.
      const mall = fakeMall([COUNTERPARTY_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: { accessId: 'acc-already-deleted' },
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-revoke-counterparty-access-not-found');
      assert.equal(mall.calls.deleted.length, 0);
      assert.equal(calls.length, 0);
    });

    it('[HR20] trigger on a plain app-scope stream works via accessId (counterparty derived from the access)', async () => {
      // The client helpers default the trigger stream to the invite's
      // own app-scope stream — neither chats nor collectors, so no
      // counterparty can be parsed from the stream id.
      const mall = fakeMall([COUNTERPARTY_ACCESS]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:study-1'],
          content: { accessId: 'acc-counterparty' },
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.equal(r.peerNotified, true);
      assert.ok(r.deletedAccessIds.includes('acc-counterparty'));
      const sent = JSON.parse(calls[0].init.body);
      assert.equal(sent.content.accessId, 'acc-counterparty');
    });
  });

  describe('[CMCHR-INVITE] requester-side invite marked revoked on local revoke', () => {
    // When the deleted relationship access is the requester's back-channel
    // (it carries the `capabilityId` key), the single-use invite it descends
    // from is marked revoked on its trigger. An open-link invite is left alone:
    // the deleted access was the subject's join. On the accepter side nothing
    // is marked.
    const STAMPED_COUNTERPARTY_ACCESS = {
      id: 'acc-counterparty',
      type: 'shared',
      clientData: {
        cmc: {
          role: 'counterparty',
          appCode: 'my-app',
          capabilityId: 'cap-x',
          inviteEventId: 'invite-x',
          counterparty: {
            username: 'provider-a',
            host: 'provider.example.org',
            apiEndpoint: 'https://peer-tok@provider.example.org/',
          },
        },
      },
    };

    function richMall (accessList, invite) {
      const state = { list: accessList.slice(), deleted: [], updated: [], events: new Map(), eventsUpdated: [] };
      if (invite != null) state.events.set(invite.id, invite);
      return {
        state,
        accesses: {
          async get () { return state.list; },
          async delete (userId, params) {
            state.deleted.push(params.id);
            state.list = state.list.filter((a) => a.id !== params.id);
          },
          async update (userId, params) {
            const a = state.list.find((x) => x.id === params.id);
            if (a != null) Object.assign(a, params.update);
            state.updated.push({ id: params.id, update: params.update });
          },
        },
        events: {
          async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); },
          async getOne (userId, id) { return state.events.get(id) ?? null; },
          async update (userId, event) {
            state.events.set(event.id, event);
            state.eventsUpdated.push(event);
            return event;
          },
        },
      };
    }

    async function revoke (mall) {
      const { fetch } = fakeFetch({ status: 201, body: {} });
      return handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
    }

    it('[HR29] marks the single-use invite revoked when the deleted access is the requester back-channel', async () => {
      const mall = richMall([STAMPED_COUNTERPARTY_ACCESS],
        { id: 'invite-x', type: 'consent/request-cmc', content: { status: 'accepted' } });
      const r = await revoke(mall);
      assert.equal(r.ok, true);
      assert.ok(r.deletedAccessIds.includes('acc-counterparty'));
      const invite = mall.state.events.get('invite-x');
      assert.equal(invite.content.status, 'revoked');
      assert.equal(typeof invite.content.revokedAt, 'number');
    });

    it('[HR30] marks nothing for a relationship without inviteEventId', async () => {
      const legacy = structuredClone(STAMPED_COUNTERPARTY_ACCESS);
      delete legacy.clientData.cmc.inviteEventId;
      const mall = richMall([legacy],
        { id: 'invite-x', type: 'consent/request-cmc', content: { status: 'accepted' } });
      const r = await revoke(mall);
      assert.equal(r.ok, true);
      assert.equal(mall.state.eventsUpdated.length, 0);
    });

    it('[HR31] leaves an open-link invite untouched, and marks nothing on the accepter side', async () => {
      const openLink = richMall([STAMPED_COUNTERPARTY_ACCESS],
        { id: 'invite-x', type: 'consent/request-cmc', content: { status: 'delivered', capability: { mode: 'open-link' } } });
      assert.equal((await revoke(openLink)).ok, true);
      assert.equal(openLink.state.eventsUpdated.length, 0);

      // COUNTERPARTY_ACCESS (top of file) carries no capabilityId key.
      const accepter = richMall([COUNTERPARTY_ACCESS],
        { id: 'invite-x', type: 'consent/request-cmc', content: { status: 'accepted' } });
      assert.equal((await revoke(accepter)).ok, true);
      assert.equal(accepter.state.eventsUpdated.length, 0);
      assert.equal(accepter.state.updated.length, 0);
    });

    // Accepter side: the relationship access is the data grant, stamped with
    // the LOCAL accept event id and no capabilityId key.
    const ACCEPTER_GRANT = structuredClone(COUNTERPARTY_ACCESS);
    ACCEPTER_GRANT.clientData.cmc.acceptEventId = 'accept-x';
    const ACCEPT = { id: 'accept-x', type: 'consent/accept-cmc', content: { status: 'completed' } };

    async function revokeWithTrigger (mall) {
      const { fetch } = fakeFetch({ status: 201, body: {} });
      return handleRevoke({
        userId: 'u1',
        triggerEvent: {
          id: 'revoke-trigger-1',
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app'],
          content: { accessId: 'acc-counterparty' },
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch, logger: { warn () {} } },
      });
    }

    it('[HR32] on the accepter side, records the withdrawal on the accept event with the trigger id', async () => {
      const mall = richMall([ACCEPTER_GRANT], structuredClone(ACCEPT));
      const r = await revokeWithTrigger(mall);
      assert.equal(r.ok, true);
      assert.deepEqual(r.deletedAccessIds, ['acc-counterparty']);
      const { withdrawal } = mall.state.events.get('accept-x').content;
      assert.deepEqual(Object.keys(withdrawal).sort(), ['accessId', 'at', 'by', 'revokeEventId']);
      assert.equal(withdrawal.by, 'revoke-cmc');
      assert.equal(withdrawal.accessId, 'acc-counterparty');
      assert.equal(withdrawal.revokeEventId, 'revoke-trigger-1');
      assert.equal(mall.state.events.get('accept-x').content.status, 'completed', 'the rest of the record is kept');
    });

    it('[HR33] a failing withdrawal write keeps the revoke ok with its deleted accesses', async () => {
      const mall = richMall([ACCEPTER_GRANT], structuredClone(ACCEPT));
      mall.events.update = async () => { throw new Error('store down'); };
      const r = await revokeWithTrigger(mall);
      assert.equal(r.ok, true);
      assert.deepEqual(r.deletedAccessIds, ['acc-counterparty']);
      assert.equal(r.peerNotified, true);
      assert.equal(mall.state.events.get('accept-x').content.withdrawal, undefined);
    });

    it('[HR34] a grant whose delete failed fails the revoke and is not recorded as withdrawn', async () => {
      const mall = richMall([ACCEPTER_GRANT], structuredClone(ACCEPT));
      mall.accesses.delete = async (_userId, params) => { throw new Error('cannot delete ' + params.id); };
      const r = await revokeWithTrigger(mall);
      assert.equal(r.ok, false, 'the grant survives: the revoke must not read done');
      assert.equal(r.reason, 'cmc-revoke-delete-failed');
      assert.deepEqual(r.detail.accessIds, ['acc-counterparty']);
      assert.deepEqual(r.detail.deletedAccessIds, []);
      // the delivery outcome rides along, for the retry
      assert.equal(r.detail.peerNotified, true);
      assert.equal(r.detail.peerDeliveryStatus, 201);
      assert.equal(mall.state.events.get('accept-x').content.withdrawal, undefined);
      assert.equal(mall.state.eventsUpdated.length, 0);
    });

    it('[HR37] a retry whose previous attempt reached the peer does not deliver again', async () => {
      const mall = richMall([ACCEPTER_GRANT], structuredClone(ACCEPT));
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const retryContext = {
        attempts: 1,
        lastFailureReason: 'cmc-revoke-delete-failed',
        lastFailureDetail: { accessIds: ['acc-counterparty'], peerNotified: true, peerDeliveryStatus: 201 },
      };
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: { id: 'revoke-trigger-1', type: 'consent/revoke-cmc', streamIds: [':_cmc:apps:my-app'], content: { accessId: 'acc-counterparty' } },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch, retryContext },
      });
      assert.equal(r.ok, true);
      assert.equal(calls.length, 0, 'no second delivery');
      assert.equal(r.peerNotified, true);
      assert.equal(r.peerDeliveryStatus, 201);
      assert.equal(r.deliveryFailure, undefined);
      assert.deepEqual(r.deletedAccessIds, ['acc-counterparty']);
      assert.equal(mall.state.events.get('accept-x').content.withdrawal.by, 'revoke-cmc');
    });

    it('[HR38] a retry delivers again when the previous attempt did not reach the peer, or concerned another access or failure', async () => {
      const contexts = [
        { attempts: 1, lastFailureReason: 'cmc-revoke-delete-failed', lastFailureDetail: { accessIds: ['acc-counterparty'], peerNotified: false } },
        { attempts: 1, lastFailureReason: 'cmc-revoke-delete-failed', lastFailureDetail: { accessIds: ['acc-other'], peerNotified: true } },
        { attempts: 1, lastFailureReason: 'cmc-revoke-delivery-threw', lastFailureDetail: { accessIds: ['acc-counterparty'], peerNotified: true } },
        { attempts: 1, lastFailureReason: 'cmc-revoke-delete-failed', lastFailureDetail: null },
      ];
      for (const retryContext of contexts) {
        const mall = richMall([ACCEPTER_GRANT], structuredClone(ACCEPT));
        const { fetch, calls } = fakeFetch({ status: 201, body: {} });
        const r = await handleRevoke({
          userId: 'u1',
          triggerEvent: { id: 'revoke-trigger-1', type: 'consent/revoke-cmc', streamIds: [':_cmc:apps:my-app'], content: { accessId: 'acc-counterparty' } },
          selfIdentity: SELF,
          deps: { triggerAccess: CAN_DELETE, mall, fetch, retryContext },
        });
        assert.equal(r.ok, true, JSON.stringify(retryContext));
        assert.equal(calls.length, 1, 'delivered: ' + JSON.stringify(retryContext));
      }
    });

    it('[HR39] a failed delete of the legacy paired data grant stays a warning: the revoke completes', async () => {
      const warned = [];
      const mall = fakeMall([COUNTERPARTY_ACCESS, DATA_GRANT_ACCESS]);
      const deleteOk = mall.accesses.delete;
      mall.accesses.delete = async (userId, params) => {
        if (params.id === 'acc-data-grant') throw new Error('storage down');
        return deleteOk(userId, params);
      };
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: { type: 'consent/revoke-cmc', streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'], content: {} },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch, logger: { warn: (m) => warned.push(m) } },
      });
      assert.equal(r.ok, true);
      assert.deepEqual(r.deletedAccessIds, ['acc-counterparty']);
      assert.ok(warned.some((m) => /data-grant/.test(m)), JSON.stringify(warned));
    });

    it('[HR35] a delete that threw while the access was removed by another path still completes', async () => {
      // a raw delete raced the trigger: the end state is the one wanted
      const mall = richMall([ACCEPTER_GRANT], structuredClone(ACCEPT));
      mall.accesses.delete = async (_userId, params) => {
        mall.state.list = mall.state.list.filter((a) => a.id !== params.id);
        throw new Error('unknown resource ' + params.id);
      };
      const r = await revokeWithTrigger(mall);
      assert.equal(r.ok, true);
      assert.deepEqual(r.deletedAccessIds, []);
      // the path that deleted it records the withdrawal, not this one
      assert.equal(mall.state.events.get('accept-x').content.withdrawal, undefined);
    });

    it('[HR36] on the requester side, a failed delete leaves the invite unstamped and fails the revoke', async () => {
      const mall = richMall([STAMPED_COUNTERPARTY_ACCESS],
        { id: 'invite-x', type: 'consent/request-cmc', content: { status: 'accepted' } });
      mall.accesses.delete = async () => { throw new Error('storage down'); };
      const r = await revoke(mall);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-revoke-delete-failed');
      assert.equal(mall.state.events.get('invite-x').content.status, 'accepted');
      assert.equal(require('../src/retryQueue.ts').isRetryableReason(r.reason, r.detail), true);
    });
  });

  describe('[CMCHR-FAIL] handleRevoke failure paths', () => {
    it('[HR13] content.capabilityUrl is inert — no pre-acceptance delivery branch', async () => {
      // The former pre-acceptance branch (deliver via the capability
      // URL) was removed: no client ever emitted such triggers (invite
      // cancellation is consent/invalidate-link-cmc) and the capability
      // access could not have delivered to the peer inbox anyway. A
      // trigger still carrying capabilityUrl now takes the normal
      // acceptance-time path and fails cleanly when nothing matches —
      // with NO outbound call to the capability URL.
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:inbox'],
          content: {
            capabilityUrl: 'https://cap-tok@provider.example.org/',
            counterparty: PEER,
            reason: { en: 'withdrew' },
          },
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall: fakeMall([]), fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-revoke-counterparty-access-not-found');
      assert.equal(calls.length, 0);
    });

    it('[HR15] rejects wrong trigger type', async () => {
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: { type: 'message/chat-cmc', content: {}, streamIds: [] },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall: fakeMall([]), fetch: fakeFetch({}).fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-handler-wrong-type');
    });

    it('[HR16] surfaces missing counterparty when no streamIds and no content.counterparty', async () => {
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: { type: 'consent/revoke-cmc', content: {}, streamIds: ['some-other-stream'] },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall: fakeMall([]), fetch: fakeFetch({}).fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-revoke-counterparty-missing');
    });

    it('[HR17] surfaces "counterparty access not found" when match fails', async () => {
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall: fakeMall([]), fetch: fakeFetch({}).fetch },
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'cmc-revoke-counterparty-access-not-found');
    });
  });

  describe('[CMCHR-CORR] the forwarded revoke carries the invite id', () => {
    // The peer cannot match on our access id, which it has never seen. It CAN
    // match on the invite the relationship descends from, so we forward that
    // when the access carries it.
    const WITH_INVITE = {
      id: 'acc-counterparty',
      type: 'shared',
      clientData: {
        cmc: {
          role: 'counterparty',
          appCode: 'my-app',
          inviteEventId: 'invite-evt-1',
          offerEventId: 'offer-evt-1',
          counterparty: {
            username: 'provider-a',
            host: 'provider.example.org',
            apiEndpoint: 'https://peer-tok@provider.example.org/',
          },
        },
      },
    };

    function mallWith (accessList) {
      const state = { list: accessList.slice(), deleted: [] };
      return {
        state,
        accesses: {
          async get () { return state.list; },
          async delete (userId, params) {
            state.deleted.push(params.id);
            state.list = state.list.filter((a) => a.id !== params.id);
          },
          async update () { return null; },
        },
        events: { async get () { return []; }, async update () { return null; }, async updateWithMerge (...a) { return fakeUpdateWithMerge(this, ...a); } },
      };
    }

    async function revokeWith (access) {
      const mall = mallWith([access]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: {
          type: 'consent/revoke-cmc',
          streamIds: [':_cmc:apps:my-app:chats:provider-a--provider-example-org'],
          content: {},
        },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, true);
      assert.equal(calls.length, 1, 'expected exactly one delivery');
      return JSON.parse(calls[0].init.body).content;
    }

    it('[HR27] forwards inviteEventId when the relationship access carries it', async () => {
      const content = await revokeWith(WITH_INVITE);
      assert.equal(content.inviteEventId, 'invite-evt-1');
      assert.equal(content.offerEventId, 'offer-evt-1');
    });

    it('[HR28] omits inviteEventId rather than sending null when it is absent', async () => {
      const content = await revokeWith(COUNTERPARTY_ACCESS);
      assert.equal('inviteEventId' in content, false);
    });
  });

  describe('[CMCHR-NC] the notice content, shared with the end of a losing accept', () => {
    const { revokeNoticeContent } = require('../src/handleRevoke.ts');
    const FULL = {
      ...COUNTERPARTY_ACCESS,
      clientData: {
        cmc: {
          ...COUNTERPARTY_ACCESS.clientData.cmc,
          scopeStreamId: ':_cmc:apps:my-app:study-1',
          offerEventId: 'offer-evt-1',
          acceptEventId: 'accept-evt-1',
          inviteEventId: 'invite-evt-1',
        },
      },
    };

    it('[RVN1] revokeNoticeContent gives the body handleRevoke sends; without a reason none is sent', async () => {
      const mall = fakeMall([FULL]);
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const r = await handleRevoke({
        userId: 'u1',
        triggerEvent: { type: 'consent/revoke-cmc', streamIds: [':_cmc:apps:my-app:study-1'], content: { accessId: 'acc-counterparty', reason: { en: 'done' } } },
        selfIdentity: SELF,
        deps: { triggerAccess: CAN_DELETE, mall, fetch },
      });
      assert.equal(r.ok, true, JSON.stringify(r));
      const sent = JSON.parse(calls[0].init.body).content;
      const built = JSON.parse(JSON.stringify(revokeNoticeContent(FULL, SELF, { en: 'done' })));
      assert.equal(typeof sent.revokedAt, 'number');
      assert.ok(Math.abs(built.revokedAt - sent.revokedAt) < 5);
      assert.deepEqual({ ...built, revokedAt: 0 }, { ...sent, revokedAt: 0 });
      assert.deepEqual(Object.keys(sent).sort(), ['acceptEventId', 'accessId', 'appCode', 'from', 'inviteEventId', 'offerEventId', 'reason', 'revokedAt', 'scopeStreamId']);
      const bare = JSON.parse(JSON.stringify(revokeNoticeContent(FULL, SELF)));
      assert.equal('reason' in bare, false);
      const v = require('../src/validators.ts').validateRevoke(bare);
      assert.equal(v.valid, true, JSON.stringify(v.errors));
    });
  });
});
