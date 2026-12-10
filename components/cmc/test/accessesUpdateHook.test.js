/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — accessesUpdateHook tests.
 *
 * [CMCAU] covers the accesses.update post-hook + AsyncLocalStorage-based
 * suppression for CMC-handler-initiated updates.
 */

const assert = require('node:assert/strict');
const {
  createAccessesUpdatePostHook,
  isSuppressed,
  runWithSuppression,
} = require('../src/accessesUpdateHook.ts');
const { assertOutboundUrl } = require('./_fake-assertions.cjs');

function fakeMall (opts = {}) {
  const calls = { eventsCreated: [] };
  return {
    calls,
    events: {
      async create (_userId, params) {
        calls.eventsCreated.push(params);
        if (opts.failEventCreate) throw new Error('event-fail');
        return { id: 'ev-' + calls.eventsCreated.length, ...params };
      },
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
        ok: spec.status >= 200 && spec.status < 300,
        async json () { return spec.body; },
        async text () { return JSON.stringify(spec.body); },
      });
    },
    calls,
  };
}

const CMC_COUNTERPARTY_ACCESS = {
  id: 'acc-counterparty',
  permissions: [{ streamId: 's', level: 'read' }],
  clientData: {
    cmc: {
      role: 'counterparty',
      appCode: 'my-app',
      counterparty: {
        username: 'alice',
        host: 'pryv.me',
        apiEndpoint: 'https://peer-tok@pryv.me/',
        // The peer-side collectors stream (stored at handshake time) —
        // scope-update deliveries target THIS stream, never the peer's
        // inbox (system-family types are rejected there).
        remoteCollectorStreamId: ':_cmc:apps:my-app:collectors:bob--pryv-me',
      },
    },
  },
};

describe('[CMCAU] cmc/accessesUpdateHook', () => {
  describe('[CMCAU-RUN] post-hook fires for CMC accesses', () => {
    it('[AU45] writes local audit + delivers to peer on counterparty access update', async () => {
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const hook = createAccessesUpdatePostHook({ mall, fetch });
      const r = await hook(
        'u1',
        { ...CMC_COUNTERPARTY_ACCESS, permissions: [] },
        { ...CMC_COUNTERPARTY_ACCESS, permissions: [{ streamId: 'x', level: 'read' }] }
      );
      assert.equal(r.ran, true);
      assert.equal(r.peerNotified, true);
      assert.ok(r.localAuditEventId);
      // Local audit event written to OUR collectors stream
      assert.equal(mall.calls.eventsCreated.length, 1);
      assert.deepEqual(mall.calls.eventsCreated[0].streamIds, [
        ':_cmc:apps:my-app:collectors:alice--pryv-me',
      ]);
      assert.equal(mall.calls.eventsCreated[0].type, 'consent/scope-update-cmc');
      // time stamped on the local audit event — without it the audit
      // event disappears from time-ordered queries that the doctor
      // app uses to surface counterparty-side scope-update activity.
      assert.equal(typeof mall.calls.eventsCreated[0].time, 'number');
      assert.ok(mall.calls.eventsCreated[0].time > 0,
        'audit event time must be a positive unix-seconds value');
      // Outbound POST to the PEER'S collectors stream (system-family
      // types are rejected on their inbox by inboxWriteHook).
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://pryv.me/events');
      const sent = JSON.parse(calls[0].init.body);
      assert.equal(sent.type, 'consent/scope-update-cmc');
      assert.deepEqual(sent.streamIds, [':_cmc:apps:my-app:collectors:bob--pryv-me']);
      assert.equal(sent.content.source, 'post-hook');
      assert.deepEqual(sent.content.newPermissions, [{ streamId: 'x', level: 'read' }]);
      // The delivered content must pass the RECEIVING side's schema —
      // the exact blind spot that silently broke inbox deliveries.
      const v = require('../src/validators.ts').validateSystemScopeUpdate(sent.content);
      assert.equal(v.valid, true, 'peer-side validateSystemScopeUpdate must accept the payload: ' + JSON.stringify(v.errors));
    });

    it('[AUHN1] the local audit event is notified to the per-call notifier, once, by its stored id; none when it could not be written', async () => {
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const before = { ...CMC_COUNTERPARTY_ACCESS, permissions: [] };
      const after = { ...CMC_COUNTERPARTY_ACCESS, permissions: [{ streamId: 'x', level: 'read' }] };
      const notified = [];
      const r = await createAccessesUpdatePostHook({ mall: fakeMall(), fetch })('u1', before, after, (u, e) => notified.push([u, e.id]));
      assert.equal(r.localAuditEventId, 'ev-1');
      assert.deepEqual(notified, [['u1', 'ev-1']]);
      const none = [];
      await createAccessesUpdatePostHook({ mall: fakeMall({ failEventCreate: true }), fetch: fakeFetch({ status: 201, body: {} }).fetch })('u1', before, after, (u, e) => none.push(e.id));
      assert.deepEqual(none, []);
    });

    it('[AU11] falls back to backChannelApiEndpoint when counterparty.apiEndpoint is absent', async () => {
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const hook = createAccessesUpdatePostHook({ mall, fetch });
      const acc = {
        ...CMC_COUNTERPARTY_ACCESS,
        clientData: {
          cmc: {
            ...CMC_COUNTERPARTY_ACCESS.clientData.cmc,
            counterparty: {
              ...CMC_COUNTERPARTY_ACCESS.clientData.cmc.counterparty,
              apiEndpoint: undefined,
            },
            backChannelApiEndpoint: 'https://bc-tok@pryv.me/',
          },
        },
      };
      const r = await hook('u1', undefined, acc);
      assert.equal(r.ran, true);
      assert.equal(r.peerNotified, true);
      assert.equal(calls[0].url, 'https://pryv.me/events');
    });

    it('[AU12] ran but peer not notified when no remoteCollectorStreamId is stored', async () => {
      const warned = [];
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const hook = createAccessesUpdatePostHook({ mall, fetch, logger: { warn: (m) => warned.push(m) } });
      const acc = {
        ...CMC_COUNTERPARTY_ACCESS,
        clientData: {
          cmc: {
            ...CMC_COUNTERPARTY_ACCESS.clientData.cmc,
            counterparty: {
              ...CMC_COUNTERPARTY_ACCESS.clientData.cmc.counterparty,
              remoteCollectorStreamId: undefined,
            },
          },
        },
      };
      const r = await hook('u1', undefined, acc);
      assert.equal(r.ran, true);
      assert.equal(r.peerNotified, false);
      // Local audit still written; no outbound attempted.
      assert.ok(r.localAuditEventId);
      assert.equal(calls.length, 0);
      assert.equal(warned.length, 1);
    });

    it('[AU46] also fires for data-grant access role', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const hook = createAccessesUpdatePostHook({ mall, fetch });
      const r = await hook(
        'u1',
        undefined,
        {
          ...CMC_COUNTERPARTY_ACCESS,
          clientData: {
            cmc: { ...CMC_COUNTERPARTY_ACCESS.clientData.cmc, role: 'data-grant' },
          },
        }
      );
      assert.equal(r.ran, true);
    });
  });

  describe('[CMCAU-PH] cmc.allowedPeerHosts', () => {
    it('[CAPHM] the owner\'s change is recorded locally, the peer of a host that is not allowed is not told', async () => {
      const { peerPolicyOf } = require('./_peerPolicy.cjs');
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const run = (list) => createAccessesUpdatePostHook({ mall, fetch, peerPolicy: peerPolicyOf(list) })('u1', { ...CMC_COUNTERPARTY_ACCESS, permissions: [] }, CMC_COUNTERPARTY_ACCESS);
      const r = await run([]);
      assert.deepEqual([r.ran, r.peerNotified, r.localAuditEventId], [true, false, 'ev-1']);
      assert.equal(calls.length, 0);
      // The rule is the recorded identity host, not only the URL: `x.me` lets
      // `<label>.me` be contacted, it does not allow `pryv.me`.
      assert.equal((await run(['x.me'])).peerNotified, false);
      assert.equal(calls.length, 0);
      assert.equal((await run(['pryv.me'])).peerNotified, true);
      assert.equal(calls.length, 1);
    });
  });

  describe('[CMCAU-LOC] where the local record is written', () => {
    const NESTED = ':_cmc:apps:my-app:study-a';
    async function localStreamIdsFor (before, after) {
      const mall = fakeMall();
      const hook = createAccessesUpdatePostHook({ mall, fetch: fakeFetch({ status: 201, body: {} }).fetch });
      await hook('u1', before, after);
      assert.equal(mall.calls.eventsCreated.length, 1);
      return mall.calls.eventsCreated[0].streamIds;
    }
    function withCmc (extra, permissions = CMC_COUNTERPARTY_ACCESS.permissions) {
      return {
        ...CMC_COUNTERPARTY_ACCESS,
        permissions,
        clientData: { cmc: { ...CMC_COUNTERPARTY_ACCESS.clientData.cmc, ...extra } },
      };
    }

    it('[AU13] a nested scope stamped on the access: that scope\'s collectors stream', async () => {
      const acc = withCmc({ scopeStreamId: NESTED });
      assert.deepEqual(await localStreamIdsFor(undefined, acc), [NESTED + ':collectors:alice--pryv-me']);
    });

    it('[AU14] no stamped scope: the scope of the access\'s own channel permissions', async () => {
      const acc = withCmc({}, [{ streamId: NESTED + ':collectors:alice--pryv-me', level: 'contribute' }]);
      assert.deepEqual(await localStreamIdsFor(undefined, acc), [NESTED + ':collectors:alice--pryv-me']);
    });

    it('[AU15] the update dropped the channel permissions: the scope they had before', async () => {
      const before = withCmc({}, [{ streamId: NESTED + ':collectors:alice--pryv-me', level: 'contribute' }]);
      const after = withCmc({}, [{ streamId: 'x', level: 'read' }]);
      assert.deepEqual(await localStreamIdsFor(before, after), [NESTED + ':collectors:alice--pryv-me']);
    });

    it('[AU16] a recorded scope outside the app region: the app root, as for an unresolved scope', async () => {
      const acc = withCmc({ scopeStreamId: ':_cmc:_internal:retries' });
      assert.deepEqual(await localStreamIdsFor(undefined, acc), [':_cmc:apps:my-app:collectors:alice--pryv-me']);
    });

    it('[AU17] a name no slug can be made of: no stream is guessed', async () => {
      const mall = fakeMall();
      const hook = createAccessesUpdatePostHook({ mall, fetch: fakeFetch({ status: 201, body: {} }).fetch });
      await hook('u1', undefined, withCmc({ scopeStreamId: NESTED, counterparty: { ...CMC_COUNTERPARTY_ACCESS.clientData.cmc.counterparty, username: 'al--ice-' } }));
      assert.equal(mall.calls.eventsCreated.length, 0);
    });
  });

  describe('[CMCAU-SKIP] post-hook skips non-CMC + missing-apiendpoint', () => {
    it('[AU47] skips when access has no clientData.cmc', async () => {
      const mall = fakeMall();
      const hook = createAccessesUpdatePostHook({ mall, fetch: fakeFetch({}).fetch });
      const r = await hook('u1', undefined, { id: 'a', clientData: {} });
      assert.equal(r.ran, false);
      assert.equal(r.reason, 'not-a-cmc-managed-access');
    });

    it('[AU48] skips when role is not counterparty or data-grant', async () => {
      const mall = fakeMall();
      const hook = createAccessesUpdatePostHook({ mall, fetch: fakeFetch({}).fetch });
      const r = await hook('u1', undefined, {
        id: 'a',
        clientData: { cmc: { role: 'capability' } },
      });
      assert.equal(r.ran, false);
      assert.equal(r.reason, 'not-a-cmc-managed-access');
    });

    it('[AU05] skips when counterparty.apiEndpoint is missing', async () => {
      const mall = fakeMall();
      const hook = createAccessesUpdatePostHook({ mall, fetch: fakeFetch({}).fetch });
      const acc = {
        ...CMC_COUNTERPARTY_ACCESS,
        clientData: {
          cmc: {
            ...CMC_COUNTERPARTY_ACCESS.clientData.cmc,
            counterparty: { username: 'a', host: 'b.com' }, // no apiEndpoint
          },
        },
      };
      const r = await hook('u1', undefined, acc);
      assert.equal(r.ran, false);
      assert.equal(r.reason, 'no-peer-apiendpoint');
    });
  });

  describe('[CMCAU-SUP] suppression', () => {
    it('[AU06] runWithSuppression sets the flag for the duration of the fn', async () => {
      assert.equal(isSuppressed(), false);
      let inFlag = null;
      await runWithSuppression(async () => {
        inFlag = isSuppressed();
      });
      assert.equal(inFlag, true);
      // Flag is back off outside the wrapped fn.
      assert.equal(isSuppressed(), false);
    });

    it('[AU07] hook skips when invoked inside runWithSuppression', async () => {
      const mall = fakeMall();
      const { fetch, calls } = fakeFetch({ status: 201, body: {} });
      const hook = createAccessesUpdatePostHook({ mall, fetch });
      let res;
      await runWithSuppression(async () => {
        res = await hook('u1', undefined, CMC_COUNTERPARTY_ACCESS);
      });
      assert.equal(res.ran, false);
      assert.equal(res.reason, 'suppressed-by-cmc-handler');
      // No outbound delivery, no local audit
      assert.equal(calls.length, 0);
      assert.equal(mall.calls.eventsCreated.length, 0);
    });

    it('[AU08] suppression is per-async-context — concurrent non-suppressed call still fires', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch([
        { status: 201, body: {} },
        { status: 201, body: {} },
      ]);
      const hook = createAccessesUpdatePostHook({ mall, fetch });
      // One call inside suppression, one outside, in parallel.
      const [a, b] = await Promise.all([
        runWithSuppression(async () => hook('u1', undefined, CMC_COUNTERPARTY_ACCESS)),
        hook('u1', undefined, CMC_COUNTERPARTY_ACCESS),
      ]);
      assert.equal(a.ran, false);
      assert.equal(b.ran, true);
    });
  });

  describe('[CMCAU-FAIL] hook resilience', () => {
    it('[AU09] local audit-event failure is logged + does not block peer delivery', async () => {
      const mall = fakeMall({ failEventCreate: true });
      const { fetch } = fakeFetch({ status: 201, body: {} });
      const hook = createAccessesUpdatePostHook({ mall, fetch });
      const r = await hook('u1', undefined, CMC_COUNTERPARTY_ACCESS);
      assert.equal(r.ran, true);
      assert.equal(r.peerNotified, true);
      assert.equal(r.localAuditEventId, undefined);
    });

    it('[AU10] peer-5xx surfaces peerNotified=false but hook does not throw', async () => {
      const mall = fakeMall();
      const { fetch } = fakeFetch({ status: 503, body: { error: 'down' } });
      const hook = createAccessesUpdatePostHook({ mall, fetch });
      const r = await hook('u1', undefined, CMC_COUNTERPARTY_ACCESS);
      assert.equal(r.ran, true);
      assert.equal(r.peerNotified, false);
      assert.equal(r.peerDeliveryStatus, 503);
    });
  });
});
