/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * cmc/* content validator tests.
 *
 * [CMCVAL] suite covers the write-side schemas every CMC event type
 * has to satisfy before the orchestration loop sees the trigger.
 */

const assert = require('node:assert/strict');
const V = require('../src/validators.ts');

function expectValid (eventType, content) {
  const r = V.validate(eventType, content);
  assert.deepEqual(
    { valid: r.valid, errors: r.errors },
    { valid: true, errors: [] },
    `expected ${eventType} to validate; got errors: ${r.errors.join('; ')}`
  );
}

function expectInvalid (eventType, content, mustIncludeSubstr) {
  const r = V.validate(eventType, content);
  assert.equal(r.valid, false, `expected ${eventType} to fail validation`);
  if (mustIncludeSubstr) {
    assert.ok(
      r.errors.some((e) => e.includes(mustIncludeSubstr)),
      `expected error to include "${mustIncludeSubstr}"; got: ${r.errors.join('; ')}`
    );
  }
}

const VALID_PERMS = [
  { streamId: 'fertility', level: 'read' },
  { streamId: 'symptom', level: 'read' },
];

const VALID_REQUEST = {
  to: null,
  capabilityRequested: true,
  request: {
    title: { en: 'example consent' },
    description: { en: 'share fertility + symptom data for 3 months' },
    consent: { en: 'I agree.' },
    permissions: VALID_PERMS,
    features: { chat: true, systemMessaging: false },
    expiresAt: 1736294400,
  },
  requesterMeta: { displayName: 'Dr. Smith — Example', appId: 'example-app' },
};

describe('[CMCVAL] cmc/validators', () => {
  describe('[CMCVAL-DISP] dispatcher', () => {
    it('[V01] isKnownEventType true for every event type in the catalogue', () => {
      const C = require('../src/constants.ts');
      for (const t of [
        ...C.EVENT_TYPES_LIFECYCLE,
        ...C.EVENT_TYPES_CHAT,
        ...C.EVENT_TYPES_SYSTEM,
      ]) {
        assert.ok(V.isKnownEventType(t), `expected ${t} to be known`);
      }
    });

    it('[V02] unknown event types are rejected with a clear message', () => {
      const r = V.validate('cmc/nonsense-v1', {});
      assert.equal(r.valid, false);
      assert.ok(r.errors.some((e) => e.includes('unknown cmc event type')));
    });
  });

  describe('[CMCVAL-REQ] consent/request-cmc', () => {
    it('[VR01] accepts a fully-formed open-invite request', () => {
      expectValid('consent/request-cmc', VALID_REQUEST);
    });

    it('[VR02] accepts a directed invite with `to`', () => {
      expectValid('consent/request-cmc', { ...VALID_REQUEST, to: 'jane' });
    });

    it('[VR03] rejects missing request.permissions', () => {
      const bad = { ...VALID_REQUEST, request: { ...VALID_REQUEST.request, permissions: undefined } };
      expectInvalid('consent/request-cmc', bad, 'permissions');
    });

    it('[VR04] rejects request.permissions with unknown level', () => {
      const bad = {
        ...VALID_REQUEST,
        request: {
          ...VALID_REQUEST.request,
          permissions: [{ streamId: 'x', level: 'admin' }],
        },
      };
      expectInvalid('consent/request-cmc', bad, 'level');
    });

    it('[VRNM1] rejects an exclusion mask (level none) in an offer, which every accept would refuse; a membership offer keeps its own rule', () => {
      const masked = [{ streamId: 'x', level: 'read' }, { streamId: 'x-private', level: 'none' }];
      const bad = { ...VALID_REQUEST, request: { ...VALID_REQUEST.request, permissions: masked } };
      expectInvalid('consent/request-cmc', bad, 'positive access only');
      const membership = V.validateRequest({ ...VALID_REQUEST, request: { ...VALID_REQUEST.request, membership: true, permissions: masked } });
      assert.ok(!(membership.errors ?? []).some((e) => e.includes('positive access only')), JSON.stringify(membership));
    });

    it('[VR05] rejects localizable text given as plain string', () => {
      const bad = {
        ...VALID_REQUEST,
        request: { ...VALID_REQUEST.request, title: 'example consent' },
      };
      expectInvalid('consent/request-cmc', bad, 'title');
    });

    it('[VR06] rejects non-boolean features.chat', () => {
      const bad = {
        ...VALID_REQUEST,
        request: { ...VALID_REQUEST.request, features: { chat: 'yes' } },
      };
      expectInvalid('consent/request-cmc', bad, 'features.chat');
    });

    it('[VR07] accepts request.expiresAt: null (no expiry; the mode check lives in the mint hook)', () => {
      expectValid('consent/request-cmc', {
        ...VALID_REQUEST,
        request: { ...VALID_REQUEST.request, expiresAt: null },
      });
    });

    describe('requireVerifiedEmail', () => {
      const EMAIL_READ = { streamId: ':system:email', level: 'read' };
      function withRequest (request) {
        return { ...VALID_REQUEST, request: { ...VALID_REQUEST.request, permissions: [...VALID_PERMS, EMAIL_READ], ...request } };
      }

      it('[RVE1] rejects a value that is not a boolean', () => {
        for (const requireVerifiedEmail of ['yes', 1, {}, []]) {
          expectInvalid('consent/request-cmc', withRequest({ requireVerifiedEmail }), 'requireVerifiedEmail: must be a boolean');
        }
      });

      it('[RVE2] rejects true when the offer does not ask to read the email', () => {
        for (const permissions of [
          VALID_PERMS,
          [...VALID_PERMS, { streamId: ':system:email', level: 'contribute' }],
          [...VALID_PERMS, { streamId: '*', level: 'read' }],
        ]) {
          expectInvalid('consent/request-cmc', withRequest({ requireVerifiedEmail: true, permissions }), 'must ask :system:email');
        }
      });

      it('[RVE3] rejects true when the person may leave the email entry out', () => {
        expectInvalid('consent/request-cmc', withRequest({ requireVerifiedEmail: true, allowUserChoice: true }), 'must be mandatory');
      });

      it('[RVE4] rejects true on a membership offer', () => {
        expectInvalid('consent/request-cmc', withRequest({ requireVerifiedEmail: true, membership: true }), 'a membership offer cannot');
      });

      it('[RVE5] accepts a valid offer, and leaves any other offer alone', () => {
        expectValid('consent/request-cmc', withRequest({ requireVerifiedEmail: true }));
        // the store-prefixed spelling of the same stream
        expectValid('consent/request-cmc', withRequest({
          requireVerifiedEmail: true,
          permissions: [...VALID_PERMS, { streamId: ':account::system:email', level: 'read' }],
        }));
        expectValid('consent/request-cmc', withRequest({
          requireVerifiedEmail: true,
          allowUserChoice: true,
          permissions: [...VALID_PERMS, { ...EMAIL_READ, mandatory: true }],
        }));
        for (const requireVerifiedEmail of [false, null, undefined]) {
          expectValid('consent/request-cmc', withRequest({ requireVerifiedEmail, permissions: VALID_PERMS, allowUserChoice: true }));
        }
      });
    });
  });

  describe('[CMCVAL-ACC] consent/accept-cmc', () => {
    it('[VA01] accepts a minimal accept', () => {
      expectValid('consent/accept-cmc', { capabilityUrl: 'https://AbC@example.com/' });
    });

    it('[VA02] accepts extra + accessName', () => {
      expectValid('consent/accept-cmc', {
        capabilityUrl: 'https://AbC@example.com/',
        extra: { chat: true },
        accessName: 'Example access',
      });
    });

    it('[VA03] rejects missing capabilityUrl', () => {
      expectInvalid('consent/accept-cmc', {}, 'capabilityUrl');
    });

    it('[VA04] rejects malformed features', () => {
      const base = { capabilityUrl: 'https://AbC@example.com/' };
      expectInvalid('consent/accept-cmc', { ...base, features: { chat: 'yes' } }, 'features.chat');
      expectInvalid('consent/accept-cmc', { ...base, features: { systemMessaging: 1 } }, 'features.systemMessaging');
      expectInvalid('consent/accept-cmc', { ...base, features: 'none' }, 'features');
      expectInvalid('consent/accept-cmc', { ...base, features: [true] }, 'features');
    });

    it('[VA05] accepts well-formed features, partial or null', () => {
      const base = { capabilityUrl: 'https://AbC@example.com/' };
      expectValid('consent/accept-cmc', { ...base, features: { chat: false } });
      expectValid('consent/accept-cmc', { ...base, features: { chat: true, systemMessaging: false } });
      expectValid('consent/accept-cmc', { ...base, features: null });
    });
  });

  describe('[CMCVAL-REF] consent/refuse-cmc', () => {
    it('[VF01] accepts refuse with localizable reason', () => {
      expectValid('consent/refuse-cmc', {
        capabilityUrl: 'https://AbC@example.com/',
        reason: { en: 'Not at this time.' },
      });
    });

    it('[VF02] rejects refuse without capabilityUrl', () => {
      expectInvalid('consent/refuse-cmc', { reason: { en: 'no' } }, 'capabilityUrl');
    });
  });

  describe('[CMCVAL-REV] consent/revoke-cmc', () => {
    it('[VRK01] accepts revoke with accessId', () => {
      expectValid('consent/revoke-cmc', { accessId: 'abc123' });
    });

    it('[VRK02] rejects revoke without accessId', () => {
      expectInvalid('consent/revoke-cmc', {}, 'accessId');
    });
  });

  describe('[CMCVAL-CHA] message/chat-cmc', () => {
    it('[VC01] accepts short chat message', () => {
      expectValid('message/chat-cmc', { content: 'Hello!' });
    });

    it('[VC02] rejects empty content', () => {
      expectInvalid('message/chat-cmc', { content: '' }, 'content');
    });

    it('[VC03] rejects > 10 KB content', () => {
      const big = 'x'.repeat(10 * 1024 + 1);
      expectInvalid('message/chat-cmc', { content: big }, '10 KB');
    });
  });

  describe('[CMCVAL-SYS] notification/alert-cmc + notification/ack-cmc', () => {
    it('[VS01] accepts info alert with ackRequired', () => {
      expectValid('notification/alert-cmc', {
        level: 'info',
        title: { en: 'Daily check-in' },
        body: { en: 'Complete today\'s questionnaire.' },
        ackRequired: true,
        ackId: 'daily-2026-05-13',
      });
    });

    it('[VS02] rejects alert with invalid level', () => {
      expectInvalid(
        'notification/alert-cmc',
        { level: 'urgent', title: { en: 'x' }, body: { en: 'x' } },
        'level'
      );
    });

    it('[VS03] accepts ack with alertEventId + ackId', () => {
      expectValid('notification/ack-cmc', { alertEventId: 'evt123', ackId: 'daily-2026-05-13' });
    });

    it('[VS04] rejects ack missing ackId', () => {
      expectInvalid('notification/ack-cmc', { alertEventId: 'evt123' }, 'ackId');
    });
  });

  describe('[CMCVAL-SCO] system-scope-request + system-scope-update', () => {
    it('[VC04] accepts scope-request with newPermissions + message', () => {
      expectValid('consent/scope-request-cmc', {
        newPermissions: [{ streamId: 'nutrition', level: 'read' }],
        message: { en: 'Could I also see your nutrition log?' },
      });
    });

    it('[VC05] rejects scope-request with empty permissions array', () => {
      expectInvalid(
        'consent/scope-request-cmc',
        { newPermissions: [] },
        'newPermissions'
      );
    });

    it('[VC06] accepts scope-update as response (scopeRequestEventId + accept)', () => {
      expectValid('consent/scope-update-cmc', {
        scopeRequestEventId: 'evt-req-123',
        accept: true,
      });
    });

    it('[VC07] accepts scope-update as self-initiated (newPermissions only)', () => {
      expectValid('consent/scope-update-cmc', {
        newPermissions: [{ streamId: 'sleep', level: 'read' }],
      });
    });

    it('[VC09] an offer may not ask a stream the plugin manages on the accepter\'s account; star and the accepter\'s own app streams pass', () => {
      const withPerms = (permissions) => ({ ...VALID_REQUEST, request: { ...VALID_REQUEST.request, permissions } });
      for (const bad of [':_cmc:inbox', ':_cmc:_internal:retries', ':_cmc:_internal:members', ':_cmc:apps', ':_cmc:apps:my-app:study:chats:x--y', ':_cmc:apps:my-app:study:collectors:x--y']) {
        const r = V.validate('consent/request-cmc', withPerms([{ streamId: 'fertility', level: 'read' }, { streamId: bad, level: 'read' }]));
        assert.equal(r.valid, false, bad + ' must be refused');
        assert.ok(r.errors.some((e) => e.includes(bad) && e.includes('managed by the plugin')), r.errors.join('; '));
      }
      for (const ok of ['*', ':_cmc:apps:my-app', ':_cmc:apps:my-app:study', 'fertility']) {
        assert.equal(V.validate('consent/request-cmc', withPerms([{ streamId: ok, level: 'read' }])).valid, true, ok + ' must pass');
      }
      assert.deepEqual(V.offerPermissionViolations([{ feature: 'selfRevoke', setting: 'forbidden' }, { streamId: 'x', level: 'read' }]), []);
    });

    it('[RFO12] an offer may not hand relationshipReach to the requester (refused at write); forbidding it passes', () => {
      const withPerms = (permissions) => ({ ...VALID_REQUEST, request: { ...VALID_REQUEST.request, permissions } });
      expectInvalid('consent/request-cmc', withPerms([{ streamId: 'fertility', level: 'read' }, { feature: 'relationshipReach', setting: 'allowed' }]),
        'relationshipReach feature cannot be offered');
      expectValid('consent/request-cmc', withPerms([{ streamId: 'fertility', level: 'read' }, { feature: 'relationshipReach', setting: 'forbidden' }]));
    });

    it('[RFO12B] a scope request or a scope update may not hand relationshipReach to the requester; forbidding it passes; an app scope stream is offerable', () => {
      // an offer may name a user-creatable app scope stream of the accepter
      assert.deepEqual(V.offerPermissionViolations([{ streamId: ':_cmc:apps:x:y', level: 'read' }]), []);
      const reach = { feature: 'relationshipReach', setting: 'allowed' };
      const plain = { streamId: 'fertility', level: 'read' };
      expectInvalid('consent/scope-request-cmc', { newPermissions: [plain, reach] }, 'relationshipReach feature cannot be granted');
      expectValid('consent/scope-request-cmc', { newPermissions: [plain, { ...reach, setting: 'forbidden' }] });
      expectInvalid('consent/scope-update-cmc', { newPermissions: [plain, reach] }, 'relationshipReach feature cannot be granted');
      expectValid('consent/scope-update-cmc', { newPermissions: [plain, { ...reach, setting: 'forbidden' }] });
      assert.equal(V.grantsRelationshipReach([plain, reach]), true);
      assert.equal(V.grantsRelationshipReach([plain, { ...reach, setting: 'forbidden' }]), false);
      assert.equal(V.grantsRelationshipReach(null), false);
    });

    it('[VC10] an offer may not name one stream twice, in any spelling', () => {
      const withPerms = (permissions) => ({ ...VALID_REQUEST, request: { ...VALID_REQUEST.request, permissions } });
      for (const twice of [
        [{ streamId: 'sleep', level: 'read' }, { streamId: 'sleep', level: 'contribute' }],
        [{ streamId: 'sleep', level: 'read' }, { streamId: ':local:sleep', level: 'read' }],
      ]) {
        const r = V.validate('consent/request-cmc', withPerms(twice));
        assert.equal(r.valid, false, JSON.stringify(twice));
        assert.ok(r.errors.some((e) => e.includes('appears more than once')), r.errors.join('; '));
      }
      assert.equal(V.validate('consent/request-cmc', withPerms([{ streamId: 'sleep', level: 'read' }, { streamId: 'diary', level: 'read' }])).valid, true);
    });

    it('[VC11] no offer, scope request nor scope update may name a stream of a hidden region (the delegation one included)', () => {
      const withPerms = (permissions) => ({ ...VALID_REQUEST, request: { ...VALID_REQUEST.request, permissions } });
      for (const hidden of [':_delegation:_internal', ':_delegation:_internal:controlled', ':local::_delegation:_internal:delegates', ':_cmc:_internal:offer:x']) {
        const offer = V.validate('consent/request-cmc', withPerms([{ streamId: 'fertility', level: 'read' }, { streamId: hidden, level: 'contribute' }]));
        assert.equal(offer.valid, false, 'offer ' + hidden);
        assert.ok(offer.errors.some((e) => e.includes(hidden)), offer.errors.join('; '));
        assert.ok(V.offerPermissionViolations([{ streamId: hidden, level: 'read' }]).length > 0, 'offerPermissionViolations ' + hidden);
        for (const type of ['consent/scope-request-cmc', 'consent/scope-update-cmc']) {
          const r = V.validate(type, { newPermissions: [{ streamId: 'sleep', level: 'read' }, { streamId: hidden, level: 'read' }] });
          assert.equal(r.valid, false, type + ' ' + hidden);
          assert.ok(r.errors.some((e) => e.includes(hidden)), r.errors.join('; '));
        }
      }
      // the namespace root of delegation is not a hidden region
      assert.equal(V.validate('consent/scope-update-cmc', { newPermissions: [{ streamId: 'sleep', level: 'read' }] }).valid, true);
    });

    it('[VC08] rejects scope-update with neither request-ref nor newPermissions', () => {
      expectInvalid('consent/scope-update-cmc', { accept: true }, 'scopeRequestEventId');
    });
  });

  it('[VIL1] invalidate-link: a capabilityId, an optional localized reason', () => {
    expectValid('consent/invalidate-link-cmc', { capabilityId: 'cap-1' });
    expectValid('consent/invalidate-link-cmc', { capabilityId: 'cap-1', reason: { en: 'sent to the wrong person' } });
    for (const content of [null, 'cap-1', {}, { capabilityId: '' }, { capabilityId: 12 }]) {
      assert.equal(V.validate('consent/invalidate-link-cmc', content).valid, false, JSON.stringify(content));
    }
    for (const reason of ['text', {}, { en: 1 }, { english: 'x' }]) {
      expectInvalid('consent/invalidate-link-cmc', { capabilityId: 'cap-1', reason }, 'content.reason');
    }
  });

  it('[RQMB1] an offer\'s requesterMeta is bounded on the author\'s own write, and read as is without the option', () => {
    const offer = (requesterMeta) => ({ ...VALID_REQUEST, requesterMeta });
    const own = (meta) => V.validate('consent/request-cmc', offer(meta), { boundRequesterMeta: true });
    const x = (n) => 'x'.repeat(n);
    const full = { displayName: x(200), appId: x(200), appUrl: x(2048), username: x(200), host: x(253), from: { username: x(200), host: x(253) }, note: x(1000), n: 12, flag: true, none: null };
    assert.deepEqual(own(full), { valid: true, errors: [] });
    assert.equal(own({ displayName: '\u00e9'.repeat(200) }).valid, true, 'characters, not bytes');
    for (const [meta, path] of [
      [{ displayName: x(201) }, 'displayName'], [{ appId: x(201) }, 'appId'], [{ appUrl: x(2049) }, 'appUrl'], [{ username: x(201) }, 'username'],
      [{ host: x(254) }, 'host'], [{ from: { host: x(254) } }, 'from.host'], [{ note: x(1001) }, 'note'], [{ list: [x(3), x(1001)] }, 'list[1]'], [{ constructor: x(1001) }, 'constructor'],
    ]) {
      const r = own(meta);
      assert.equal(r.valid, false, path);
      assert.ok(r.errors.some((e) => e.startsWith('content.requesterMeta.' + path + ': must be at most')), r.errors.join('; '));
      expectValid('consent/request-cmc', offer(meta));
    }
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => ['k' + i, x(900)]));
    assert.match(own(many).errors.join(), /at most 8192 bytes/);
    expectValid('consent/request-cmc', offer(many));
  });

  it('[RQMB2] the write hook bounds the account\'s own offer, not one a counterparty delivers (the inbox, or with its relationship access)', () => {
    const { createCmcContentValidationHook } = require('../src/hooks.ts');
    const hook = createCmcContentValidationHook({ errors: { invalidOperation: (message, data) => Object.assign(new Error(message), { data }) } });
    const run = (streamId, access) => {
      let outcome = 'none';
      hook({ newEvent: { type: 'consent/request-cmc', streamIds: [streamId], content: { ...VALID_REQUEST, requesterMeta: { displayName: 'x'.repeat(5000) } } }, access }, {}, {}, (err) => { outcome = err?.data?.id ?? 'stored'; });
      return outcome;
    };
    assert.equal(run(':_cmc:apps:my-app', { type: 'personal' }), 'cmc-invalid-event-content');
    assert.equal(run(':_cmc:inbox', { type: 'shared', clientData: { cmc: { role: 'counterparty' } } }), 'stored');
    assert.equal(run(':_cmc:inbox', { type: 'shared' }), 'stored');
  });

  it('[FPN6] an offer naming an unknown feature permission is refused with `knownFeaturesOnly`, read as is without it', () => {
    const offer = {
      ...VALID_REQUEST,
      request: { ...VALID_REQUEST.request, permissions: [...VALID_PERMS, { feature: 'webhook', setting: 'forbidden' }] },
    };
    const strict = V.validate('consent/request-cmc', offer, { knownFeaturesOnly: true });
    assert.equal(strict.valid, false);
    assert.ok(strict.errors.some((e) => e.startsWith('content.request.permissions: invalid permission at index 2: unknown feature \'webhook\'')),
      strict.errors.join('; '));
    assert.equal(V.validateRequest(offer, { knownFeaturesOnly: true }).valid, false);
    expectValid('consent/request-cmc', offer);
    const known = { ...VALID_REQUEST, request: { ...VALID_REQUEST.request, permissions: [...VALID_PERMS, { feature: 'webhooks', setting: 'forbidden' }] } };
    assert.equal(V.validate('consent/request-cmc', known, { knownFeaturesOnly: true }).valid, true);
  });
});
