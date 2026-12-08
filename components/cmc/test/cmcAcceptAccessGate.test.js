/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin — access-mint/widen trigger access-gate tests.
 *
 * [CMCAG] covers the events.create middleware that rejects
 * consent/accept-cmc and consent/scope-update-cmc writes when
 * context.access is not personal. (Revoke is not personal-token-gated:
 * [RVGT] covers its own gate, AccessLogic.canDeleteAccess on the target
 * at events.create, the rule handleRevoke applies again at dispatch.)
 */

const assert = require('node:assert/strict');
const { createCmcAcceptAccessGateHook, createCmcRevokeAccessGateHook, GATED_EVENT_TYPES } = require('../src/cmcAcceptAccessGate.ts');

function fakeErrors () {
  const captured = [];
  return {
    captured,
    factory: {
      invalidOperation (message, details) {
        const e = new Error(message);
        e.details = details;
        captured.push({ message, details });
        return e;
      },
    },
  };
}

function runMiddleware (mw, context, params, result) {
  return new Promise((resolve) => {
    mw(context, params, result, (err) => resolve(err));
  });
}

const PERSONAL = { type: 'personal', isPersonal: () => true };
const APP = { type: 'app', isPersonal: () => false };
const SHARED = { type: 'shared', isPersonal: () => false };
const CAPABILITY = { type: 'shared', isPersonal: () => false, clientData: { cmc: { kind: 'capability' } } };
const COUNTERPARTY = { type: 'shared', isPersonal: () => false, clientData: { cmc: { role: 'counterparty' } } };

describe('[CMCAG] cmc/cmcAcceptAccessGate', () => {
  it('[CMCAUTH-PT] passes a personal token through for every gated trigger', async () => {
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    for (const type of GATED_EVENT_TYPES) {
      const ctx = {
        newEvent: { streamIds: [':_cmc:apps:my-app'], type, content: {} },
        access: PERSONAL,
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined, 'expected pass for ' + type);
    }
    assert.equal(errors.captured.length, 0);
  });

  it('[CMCAUTH-AT] rejects accept from an app token with forbidden + correct error id', async () => {
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    const ctx = {
      newEvent: { streamIds: [':_cmc:apps:my-app'], type: 'consent/accept-cmc', content: {} },
      access: APP,
    };
    const err = await runMiddleware(mw, ctx, {}, {});
    assert.ok(err instanceof Error);
    assert.equal(err.details.id, 'cmc-accept-requires-personal-token');
    assert.equal(err.details.eventType, 'consent/accept-cmc');
  });

  it('[CMCAUTH-ST] rejects accept from a shared token (counterparty role irrelevant at this gate)', async () => {
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    const ctx = {
      newEvent: { streamIds: [':_cmc:apps:my-app'], type: 'consent/accept-cmc', content: {} },
      access: SHARED,
    };
    const err = await runMiddleware(mw, ctx, {}, {});
    assert.ok(err instanceof Error);
    assert.equal(err.details.id, 'cmc-accept-requires-personal-token');
  });

  it('[CMCAG-SU] rejects scope-update from a non-personal access', async () => {
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    const ctx = {
      newEvent: { streamIds: [':_cmc:apps:my-app:collectors:peer'], type: 'consent/scope-update-cmc', content: {} },
      access: APP,
    };
    const err = await runMiddleware(mw, ctx, {}, {});
    assert.ok(err instanceof Error);
    assert.equal(err.details.id, 'cmc-accept-requires-personal-token');
    assert.equal(err.details.eventType, 'consent/scope-update-cmc');
  });

  it('[CMCAG-RV] passes revoke through this gate regardless of token class', async () => {
    // Revoke is access-permission-gated inside handleRevoke (via
    // AccessLogic.canDeleteAccess — honours the `selfRevoke` feature
    // permission), NOT personal-token-gated at events.create. The gate
    // here must pass any token class through; the handler decides.
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    for (const access of [PERSONAL, APP, SHARED]) {
      const ctx = {
        newEvent: { streamIds: [':_cmc:apps:my-app:collectors:peer'], type: 'consent/revoke-cmc', content: {} },
        access,
      };
      const err = await runMiddleware(mw, ctx, {}, {});
      assert.equal(err, undefined, 'expected pass for revoke with ' + access.type);
    }
    assert.equal(errors.captured.length, 0);
  });

  it('[CMCAG-UN] passes through un-gated trigger types regardless of token class', async () => {
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    const unGated = [
      'consent/request-cmc',
      'consent/refuse-cmc',
      'consent/invalidate-link-cmc',
      'consent/scope-request-cmc',
      'message/chat-cmc',
      'notification/alert-cmc',
      'notification/ack-cmc',
      'note/txt',
    ];
    for (const type of unGated) {
      for (const access of [PERSONAL, APP, SHARED]) {
        const ctx = {
          newEvent: { streamIds: ['x'], type, content: {} },
          access,
        };
        const err = await runMiddleware(mw, ctx, {}, {});
        assert.equal(err, undefined, 'expected pass for ' + type + ' with ' + access.type);
      }
    }
    assert.equal(errors.captured.length, 0);
  });

  it('[CMCAUTH-FB] falls back to access.type === "personal" when isPersonal() is absent', async () => {
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    // Personal-typed access without the isPersonal method passes.
    const personalNoMethod = { type: 'personal' };
    const ctxOk = {
      newEvent: { streamIds: ['x'], type: 'consent/accept-cmc', content: {} },
      access: personalNoMethod,
    };
    assert.equal(await runMiddleware(mw, ctxOk, {}, {}), undefined);
    // App-typed access without the method is rejected.
    const appNoMethod = { type: 'app' };
    const ctxKo = {
      newEvent: { streamIds: ['x'], type: 'consent/accept-cmc', content: {} },
      access: appNoMethod,
    };
    const err = await runMiddleware(mw, ctxKo, {}, {});
    assert.ok(err instanceof Error);
    assert.equal(err.details.id, 'cmc-accept-requires-personal-token');
  });

  it('[CMCAUTH-CAP] passes through the accept a capability-role access delivers (cross-platform accept delivery), nothing else', async () => {
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    // Capability access POSTs the accept event into requester's
    // :_cmc:_internal:responses:<capId> via the capability connection.
    // Without this exemption the gate would block the handshake.
    const run = async (type) => await runMiddleware(mw, {
      newEvent: { streamIds: [':_cmc:_internal:responses:capid'], type, content: {} },
      access: CAPABILITY,
    }, {}, {});
    assert.equal(await run('consent/accept-cmc'), undefined);
    const err = await run('consent/scope-update-cmc');
    assert.ok(err instanceof Error);
    assert.equal(err.details.id, 'cmc-accept-requires-personal-token');
  });

  it('[CMCAUTH-CP] passes through the scope-update notice a counterparty-role access delivers; an accept it writes is refused', async () => {
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    const run = async (type, streamIds) => await runMiddleware(mw, {
      newEvent: { streamIds, type, content: {} },
      access: COUNTERPARTY,
    }, {}, {});
    assert.equal(await run('consent/scope-update-cmc', [':_cmc:apps:my-app:collectors:peer']), undefined);
    for (const streamIds of [[':_cmc:apps:my-app:collectors:peer'], [':_cmc:apps:my-app:chats:peer'], [':_cmc:inbox']]) {
      const err = await run('consent/accept-cmc', streamIds);
      assert.ok(err instanceof Error, streamIds[0]);
      assert.equal(err.details.id, 'cmc-accept-requires-personal-token');
      assert.doesNotMatch(err.message, /requestRevoke/);
    }
  });

  it('[ZFRF1] a relationship access (counterparty or membership) writing a refuse on a channel stream is refused; the capability access and the account\'s own accesses pass', async () => {
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    const MEMBER = { type: 'shared', isPersonal: () => false, clientData: { cmc: { role: 'member' } } };
    const run = async (access, streamIds) => await runMiddleware(mw, {
      newEvent: { streamIds, type: 'consent/refuse-cmc', content: {} },
      access,
    }, {}, {});
    for (const access of [COUNTERPARTY, MEMBER]) {
      for (const streamIds of [[':_cmc:apps:my-app:chats:peer'], [':_cmc:apps:my-app:collectors:peer'], [':_cmc:apps:my-app']]) {
        const err = await run(access, streamIds);
        assert.ok(err instanceof Error, access.clientData.cmc.role + ' ' + streamIds[0]);
        assert.equal(err.details.id, 'cmc-event-type-not-allowed');
        assert.equal(err.details.eventType, 'consent/refuse-cmc');
      }
      // On the inbox: left to the inbox hook (same id there).
      assert.equal(await run(access, [':_cmc:inbox']), undefined);
    }
    // The invited party's refusal, delivered through the capability access.
    assert.equal(await run(CAPABILITY, [':_cmc:_internal:responses:capid']), undefined);
    for (const access of [PERSONAL, APP, SHARED]) {
      assert.equal(await run(access, [':_cmc:apps:my-app']), undefined, access.type);
    }
  });

  it('[CMCAUTH-NV] passes through when newEvent is missing (defensive)', async () => {
    const errors = fakeErrors();
    const mw = createCmcAcceptAccessGateHook({ errors: errors.factory });
    const err = await runMiddleware(mw, { access: APP }, {}, {});
    assert.equal(err, undefined);
  });
});

describe('[RVGT] cmc/cmcRevokeAccessGate', () => {
  // The relationship accesses on the account. The back-channel is minted by
  // the plugin (`createdBy: 'system'`); the other one by the app `app-1`.
  const BACK_CHANNEL = {
    id: 'acc-back-channel',
    type: 'shared',
    createdBy: 'system',
    clientData: { cmc: { role: 'counterparty', counterparty: { username: 'group', host: 'core.example.org' } } },
  };
  const APP_MADE = {
    id: 'acc-app-made',
    type: 'shared',
    createdBy: 'app-1 caller',
    clientData: { cmc: { role: 'counterparty', counterparty: { username: 'peer', host: 'core.example.org' } } },
  };
  const NOT_RELATIONSHIP = { id: 'acc-plain', type: 'shared', createdBy: 'system', clientData: {} };

  // canDeleteAccess as AccessLogic decides it for these access classes.
  const judge = (access) => ({
    ...access,
    canDeleteAccess: async (target) => {
      if (access.type === 'personal') return true;
      if (target.id === access.id) return true;
      if (access.type === 'shared') return false;
      return target.type === 'shared' && typeof target.createdBy === 'string' && target.createdBy.split(' ')[0] === access.id;
    },
  });
  const APP_1 = judge({ id: 'app-1', type: 'app', isPersonal: () => false });
  const APP_2 = judge({ id: 'app-2', type: 'app', isPersonal: () => false });
  const PERSONAL_1 = judge({ id: 'personal-1', type: 'personal', isPersonal: () => true });

  function gate () {
    const errors = { captured: [] };
    errors.factory = {
      forbidden (message, data) {
        const e = new Error(message);
        e.id = 'forbidden';
        e.data = data;
        errors.captured.push({ message, data });
        return e;
      },
    };
    const reads = [];
    const mall = {
      accesses: {
        async get (userId) { reads.push(userId); return [BACK_CHANNEL, APP_MADE, NOT_RELATIONSHIP]; },
      },
    };
    return { mw: createCmcRevokeAccessGateHook({ errors: errors.factory, mall }), errors, reads };
  }
  const revoke = (accessId, streamIds = [':_cmc:apps:my-app']) =>
    ({ streamIds, type: 'consent/revoke-cmc', content: { accessId } });

  it('[RVGT1] an app token naming a back-channel the plugin minted is refused with 403 cmc-revoke-forbidden', async () => {
    const { mw, errors } = gate();
    const err = await runMiddleware(mw, { newEvent: revoke('acc-back-channel'), access: APP_1, user: { id: 'u1' } }, {}, {});
    assert.ok(err instanceof Error);
    assert.equal(err.id, 'forbidden');
    assert.equal(err.data.id, 'cmc-revoke-forbidden');
    assert.equal(err.data.accessId, 'acc-back-channel');
    assert.equal(errors.captured.length, 1);
    // Another app may not delete the relationship access app-1 created either.
    const err2 = await runMiddleware(mw, { newEvent: revoke('acc-app-made'), access: APP_2, user: { id: 'u1' } }, {}, {});
    assert.equal(err2?.data?.id, 'cmc-revoke-forbidden');
  });

  it('[RVGT2] a personal token, and an app revoking the access it created, pass', async () => {
    const { mw, errors } = gate();
    assert.equal(await runMiddleware(mw, { newEvent: revoke('acc-back-channel'), access: PERSONAL_1, user: { id: 'u1' } }, {}, {}), undefined);
    assert.equal(await runMiddleware(mw, { newEvent: revoke('acc-app-made'), access: APP_1, user: { id: 'u1' } }, {}, {}), undefined);
    // An id naming no relationship access is left to the handler (not-found there).
    assert.equal(await runMiddleware(mw, { newEvent: revoke('acc-unknown'), access: APP_1, user: { id: 'u1' } }, {}, {}), undefined);
    assert.equal(await runMiddleware(mw, { newEvent: revoke('acc-plain'), access: APP_1, user: { id: 'u1' } }, {}, {}), undefined);
    assert.equal(errors.captured.length, 0);
  });

  it('[RVGT3] peer-delivered revokes (inbox or relationship writer) and other types are not gated', async () => {
    const { mw, errors, reads } = gate();
    const COUNTERPARTY_W = judge({ id: 'cp', type: 'shared', isPersonal: () => false, clientData: { cmc: { role: 'counterparty' } } });
    const MEMBER_W = judge({ id: 'mb', type: 'shared', isPersonal: () => false, clientData: { cmc: { role: 'member' } } });
    const cases = [
      { newEvent: revoke('acc-back-channel', [':_cmc:inbox']), access: APP_1 },
      { newEvent: revoke('acc-back-channel'), access: COUNTERPARTY_W },
      { newEvent: revoke('acc-back-channel'), access: MEMBER_W },
      { newEvent: { streamIds: ['x'], type: 'consent/accept-cmc', content: { accessId: 'acc-back-channel' } }, access: APP_1 },
      { newEvent: { streamIds: ['x'], type: 'note/txt', content: 'acc-back-channel' }, access: APP_1 },
    ];
    for (const c of cases) {
      assert.equal(await runMiddleware(mw, { ...c, user: { id: 'u1' } }, {}, {}), undefined, JSON.stringify(c.newEvent));
    }
    assert.equal(errors.captured.length, 0);
    assert.deepEqual(reads, [], 'no access lookup for an ungated write');
  });

  it('[RVGT5] a capability access writes no revoke in any protocol flow: it is judged like any writer and refused at write', async () => {
    const { mw } = gate();
    const CAPABILITY_W = judge({ id: 'cap', type: 'shared', isPersonal: () => false, clientData: { cmc: { kind: 'capability' } } });
    const err = await runMiddleware(mw, { newEvent: revoke('acc-back-channel'), access: CAPABILITY_W, user: { id: 'u1' } }, {}, {});
    assert.equal(err?.data?.id, 'cmc-revoke-forbidden');
  });
});
