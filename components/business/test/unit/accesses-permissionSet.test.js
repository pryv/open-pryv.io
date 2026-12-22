/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Unit tests for the permission-set lexicon single point.
 */

const assert = require('node:assert/strict');

const ps = require('../../src/accesses/permissionSet.ts');

describe('[PSET] accesses permissionSet', () => {
  describe('[PSET-L] lexicon values', () => {
    it('[PS14] exposes the ordered level map and value lists', () => {
      assert.deepEqual(ps.PermissionLevels, {
        none: -1, read: 0, 'create-only': 1, contribute: 1, manage: 2
      });
      assert.deepEqual([...ps.PERMISSION_LEVEL_VALUES].sort(),
        ['contribute', 'create-only', 'manage', 'none', 'read']);
      // 'allowed' is the explicit form of the default-allow — it lets a minted
      // access override an inherited restriction (e.g. an OAuth session
      // credential stays self-revocable while the durable data-grant keeps the
      // offer's `forbidden`).
      assert.deepEqual([...ps.FEATURE_SETTING_VALUES], ['forbidden', 'allowed']);
    });
  });

  describe('[PSET-G] guards', () => {
    it('[PS02] recognizes stream and feature permissions', () => {
      assert.equal(ps.isStreamPermission({ streamId: 'health', level: 'read' }), true);
      assert.equal(ps.isFeaturePermission({ feature: 'selfRevoke', setting: 'forbidden' }), true);
      assert.equal(ps.isFeaturePermission({ feature: 'selfRevoke', setting: 'allowed' }), true);
      assert.equal(ps.isStreamPermission({ feature: 'selfRevoke', setting: 'forbidden' }), false);
      assert.equal(ps.isFeaturePermission({ streamId: 'health', level: 'read' }), false);
      assert.equal(ps.isStreamPermission({ streamId: 'health', level: 'root' }), false);
      assert.equal(ps.isFeaturePermission({ feature: 'selfRevoke', setting: 'maybe' }), false);
      assert.equal(ps.isStreamPermission(null), false);
      assert.equal(ps.isFeaturePermission('selfRevoke'), false);
    });
  });

  describe('[PSET-N] normalizePermissions', () => {
    it('[PS03] passes the full lexicon through, preserving display names', () => {
      const input = [
        { streamId: 'health', level: 'contribute', defaultName: 'Health', junk: true },
        { feature: 'selfRevoke', setting: 'forbidden' },
        { streamId: 'diary', level: 'create-only', name: 'Diary' }
      ];
      const out = ps.normalizePermissions(input);
      assert.deepEqual(out, [
        { streamId: 'health', level: 'contribute', defaultName: 'Health' },
        { feature: 'selfRevoke', setting: 'forbidden' },
        { streamId: 'diary', level: 'create-only', name: 'Diary' }
      ]);
    });

    it('[PS04] rejects invalid entries with the offending index', () => {
      assert.throws(() => ps.normalizePermissions('nope'), /must be an array/);
      assert.throws(() => ps.normalizePermissions([{ streamId: 'a', level: 'root' }]), /index 0/);
      assert.throws(() => ps.normalizePermissions([
        { streamId: 'a', level: 'read' },
        { feature: 'selfRevoke' }
      ]), /index 1/);
    });
  });

  describe('[PSET-S] isPermissionSubset', () => {
    const offered = [
      { streamId: 'health', level: 'read' },
      { streamId: 'diary', level: 'contribute' },
      { feature: 'selfRevoke', setting: 'forbidden' }
    ];

    it('[PS05] accepts identical and reduced sets, ignoring display names', () => {
      assert.deepEqual(ps.isPermissionSubset(offered, offered), { ok: true });
      assert.deepEqual(ps.isPermissionSubset(
        [{ streamId: 'health', level: 'read', defaultName: 'Health' }], offered), { ok: true });
      assert.deepEqual(ps.isPermissionSubset([], offered), { ok: true });
      assert.deepEqual(ps.isPermissionSubset(
        [{ feature: 'selfRevoke', setting: 'forbidden' }], offered), { ok: true });
    });

    it('[PS06] rejects widened or altered entries and reports them', () => {
      const r1 = ps.isPermissionSubset([{ streamId: 'health', level: 'manage' }], offered);
      assert.equal(r1.ok, false);
      assert.deepEqual(r1.offending, [{ streamId: 'health', level: 'manage' }]);
      const r2 = ps.isPermissionSubset([{ streamId: 'other', level: 'read' }], offered);
      assert.equal(r2.ok, false);
      const r3 = ps.isPermissionSubset([{ feature: 'selfAudit', setting: 'forbidden' }], offered);
      assert.equal(r3.ok, false);
    });
  });

  describe('[PSET-C] consent annotations + checkConsentGrant', () => {
    const offered = [
      { streamId: 'health', level: 'read', mandatory: true },
      { streamId: 'diary', level: 'contribute' },
      { feature: 'selfRevoke', setting: 'forbidden', mandatory: true },
    ];
    const consentOffered = ps.normalizePermissions(offered, { consent: true });

    it('[PS07] consent form preserves mandatory; plain form and strip drop it', () => {
      assert.deepEqual(consentOffered, offered);
      assert.deepEqual(ps.normalizePermissions(offered), [
        { streamId: 'health', level: 'read' },
        { streamId: 'diary', level: 'contribute' },
        { feature: 'selfRevoke', setting: 'forbidden' },
      ]);
      assert.deepEqual(ps.stripConsentAnnotations(consentOffered),
        ps.normalizePermissions(offered));
    });

    it('[PS08] default (no user choice) is ALL OR NOTHING', () => {
      const full = ps.normalizePermissions(offered);
      assert.deepEqual(ps.checkConsentGrant(full, consentOffered, false), { ok: true });
      const partial = [{ streamId: 'health', level: 'read' }, { feature: 'selfRevoke', setting: 'forbidden' }];
      const r = ps.checkConsentGrant(partial, consentOffered, false);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'choice-not-allowed');
      assert.deepEqual(r.offending, [{ streamId: 'diary', level: 'contribute' }]);
    });

    it('[PS09] with user choice, optional entries may be dropped but mandatory ones may not', () => {
      const keptMandatoryOnly = [
        { streamId: 'health', level: 'read' },
        { feature: 'selfRevoke', setting: 'forbidden' },
      ];
      assert.deepEqual(ps.checkConsentGrant(keptMandatoryOnly, consentOffered, true), { ok: true });
      const droppedMandatory = [{ streamId: 'diary', level: 'contribute' }];
      const r = ps.checkConsentGrant(droppedMandatory, consentOffered, true);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'mandatory-refused');
      assert.deepEqual(r.offending, [
        { streamId: 'health', level: 'read' },
        { feature: 'selfRevoke', setting: 'forbidden' },
      ]);
    });

    it('[PS10] granted outside the offer is not-subset regardless of the choice flag', () => {
      for (const allow of [false, true]) {
        const r = ps.checkConsentGrant([{ streamId: 'other', level: 'read' }], consentOffered, allow);
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'not-subset');
      }
    });
  });

  describe('[PSET-OPTIN] the optIn display annotation', () => {
    // mandatory = `mandatory: true`, opt-out = neither flag (offered
    // pre-selected, what every entry does today), opt-in = `optIn: true`
    // (offered unselected). `optIn` is display-only: it never reaches a
    // minted access and the grant rule never reads it.
    const offered = [
      { streamId: 'health', level: 'read', mandatory: true },
      { streamId: 'diary', level: 'contribute' },
      { streamId: 'location', level: 'read', optIn: true },
      { feature: 'selfAudit', setting: 'allowed', optIn: true }
    ];

    it('[PS11] consent form preserves optIn; plain form and strip drop it', () => {
      const consentForm = ps.normalizePermissions(offered, { consent: true });
      assert.deepEqual(consentForm, offered);
      const plain = [
        { streamId: 'health', level: 'read' },
        { streamId: 'diary', level: 'contribute' },
        { streamId: 'location', level: 'read' },
        { feature: 'selfAudit', setting: 'allowed' }
      ];
      assert.deepEqual(ps.normalizePermissions(offered), plain);
      assert.deepEqual(ps.stripConsentAnnotations(consentForm), plain);
    });

    it('[PS12] mandatory + optIn on one entry is rejected with the offending index', () => {
      assert.throws(
        () => ps.normalizePermissions(
          [
            { streamId: 'health', level: 'read' },
            { streamId: 'location', level: 'read', mandatory: true, optIn: true }
          ],
          { consent: true }
        ),
        /index 1: 'mandatory' and 'optIn' contradict/
      );
      // Same contradiction on a feature entry, and reported at its own index.
      assert.throws(
        () => ps.normalizePermissions(
          [{ feature: 'selfAudit', setting: 'allowed', mandatory: true, optIn: true }],
          { consent: true }
        ),
        /index 0: 'mandatory' and 'optIn' contradict/
      );
      // Outside consent context the annotations are dropped, so there is
      // nothing to contradict and the entry normalizes cleanly.
      assert.deepEqual(
        ps.normalizePermissions([{ streamId: 'location', level: 'read', mandatory: true, optIn: true }]),
        [{ streamId: 'location', level: 'read' }]
      );
    });

    it('[PS13] the grant rule returns the same verdict with and without optIn', () => {
      const withOptIn = ps.normalizePermissions(offered, { consent: true });
      const withoutOptIn = ps.normalizePermissions(
        offered.map(({ optIn, ...rest }) => rest), { consent: true });
      const all = ps.normalizePermissions(offered);
      // An opt-in entry the user leaves unticked is simply absent from the grant.
      const untickedOptIns = [
        { streamId: 'health', level: 'read' },
        { streamId: 'diary', level: 'contribute' }
      ];
      for (const granted of [all, untickedOptIns, []]) {
        for (const allowUserChoice of [false, true]) {
          assert.deepEqual(
            ps.checkConsentGrant(granted, withOptIn, allowUserChoice),
            ps.checkConsentGrant(granted, withoutOptIn, allowUserChoice)
          );
        }
      }
      // And the annotation does not make an entry droppable on its own:
      // without user choice, dropping the opt-in entries is still refused.
      const r = ps.checkConsentGrant(untickedOptIns, withOptIn, false);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'choice-not-allowed');
      assert.deepEqual(r.offending, [
        { streamId: 'location', level: 'read' },
        { feature: 'selfAudit', setting: 'allowed' }
      ]);
    });
  });

  describe('[PSET-FORBID] forbidden features in consent context', () => {
    it('[PS15] a forbidden feature is always mandatory; optIn on it is refused; plain form unchanged', () => {
      assert.deepEqual(ps.normalizePermissions([{ feature: 'webhooks', setting: 'forbidden' }], { consent: true }),
        [{ feature: 'webhooks', setting: 'forbidden', mandatory: true }]);
      assert.throws(() => ps.normalizePermissions([{ feature: 'webhooks', setting: 'forbidden', optIn: true }], { consent: true }),
        /index 0: a forbidden feature cannot be 'optIn'/);
      assert.deepEqual(ps.normalizePermissions([{ feature: 'webhooks', setting: 'forbidden', mandatory: true }]),
        [{ feature: 'webhooks', setting: 'forbidden' }]);
      // Dropping it under user choice narrows nothing: refused as mandatory.
      const offered = ps.normalizePermissions([{ streamId: 'a', level: 'read' }, { feature: 'webhooks', setting: 'forbidden' }], { consent: true });
      const r = ps.checkConsentGrant([{ streamId: 'a', level: 'read' }], offered, true);
      assert.equal(r.reason, 'mandatory-refused');
    });
  });

  describe('[PSET-MASK] consent offers reject exclusion masks (level:none)', () => {
    // `none` is an EXCLUSION MASK in AccessLogic (cannot-list / forbidden-get),
    // so an offered `none` masking a broader grant inverts the consent subset
    // rule: dropping it WIDENS access. Offers must therefore not carry masks.
    it('[PS-MASK1] a consent offer containing a level:none entry is rejected', () => {
      assert.throws(
        () => ps.normalizePermissions(
          [{ streamId: 'health', level: 'read' }, { streamId: 'medical-private', level: 'none' }],
          { consent: true }
        ),
        /level 'none'.*not allowed in a consent offer/
      );
    });

    it('[PS-MASK2] the exact review exploit (broad read + masked-out stream) cannot be offered', () => {
      // Offer: read everything EXCEPT medical-private; drop the mask → read it.
      // Rejected at offer normalization, so the accept flow never builds it.
      assert.throws(
        () => ps.normalizePermissions(
          [{ streamId: '*', level: 'read', mandatory: true }, { streamId: 'medical-private', level: 'none' }],
          { consent: true }
        ),
        /not allowed in a consent offer/
      );
    });

    it('[PS-MASK3] a granted level:none can never pass — offered can no longer carry it, so subset fails', () => {
      // Even if a caller forges a granted `none`, there is no offered twin
      // (offers reject none), so the subset check rejects it.
      const offered = ps.normalizePermissions(
        [{ streamId: 'health', level: 'read' }, { streamId: 'diary', level: 'contribute' }],
        { consent: true }
      );
      for (const allow of [false, true]) {
        const r = ps.checkConsentGrant([{ streamId: 'health', level: 'none' }], offered, allow);
        assert.equal(r.ok, false);
        assert.equal(r.reason, 'not-subset');
      }
    });

    it('[PS-MASK4] positive-only offers (read/contribute/create-only/manage/feature) still normalize fine', () => {
      const ok = ps.normalizePermissions(
        [
          { streamId: 'a', level: 'read' },
          { streamId: 'b', level: 'contribute' },
          { streamId: 'c', level: 'create-only' },
          { streamId: 'd', level: 'manage' },
          { feature: 'selfRevoke', setting: 'forbidden' },
        ],
        { consent: true }
      );
      assert.equal(ok.length, 5);
    });

    it('[PS-MASK5] level:none is still valid OUTSIDE consent (normal accesses.create masks)', () => {
      // The mask semantics are legitimate for a directly-created access;
      // the restriction is consent-offer-scoped only.
      const out = ps.normalizePermissions([{ streamId: 'x', level: 'none' }]);
      assert.deepEqual(out, [{ streamId: 'x', level: 'none' }]);
    });
  });

  describe('[PSET-CAP] level → capability mapping (matches AccessLogic)', () => {
    it('[PS-CAP1] capabilitiesForLevel matches AccessLogic predicates exactly', () => {
      assert.deepEqual(ps.capabilitiesForLevel('read'),
        { read: true, create: false, update: false, manage: false, list: true });
      // create-only: creatable + listable, but NOT readable and NOT updatable
      // — the asymmetry a numeric-rank test misses.
      assert.deepEqual(ps.capabilitiesForLevel('create-only'),
        { read: false, create: true, update: false, manage: false, list: true });
      assert.deepEqual(ps.capabilitiesForLevel('contribute'),
        { read: true, create: true, update: true, manage: false, list: true });
      assert.deepEqual(ps.capabilitiesForLevel('manage'),
        { read: true, create: true, update: true, manage: true, list: true });
    });

    it('[PS-CAP2] none / null / undefined / unknown confer nothing', () => {
      const nothing = { read: false, create: false, update: false, manage: false, list: false };
      assert.deepEqual(ps.capabilitiesForLevel('none'), nothing);
      assert.deepEqual(ps.capabilitiesForLevel(null), nothing);
      assert.deepEqual(ps.capabilitiesForLevel(undefined), nothing);
      assert.deepEqual(ps.capabilitiesForLevel('bogus'), nothing);
    });

    it('[PS-CAP3] levelCapabilityExcess flags where granted exceeds offered', () => {
      // manage vs read (the {*,manage}+{secret,read} → drop-secret case):
      // granted gains create/update/manage that offered (read) never had.
      assert.deepEqual(ps.levelCapabilityExcess('manage', 'read').sort(),
        ['create', 'manage', 'update']);
      // read vs create-only (the {*,read}+{X,create-only} → drop-X case):
      // granted gains READ that create-only masked.
      assert.deepEqual(ps.levelCapabilityExcess('read', 'create-only'), ['read']);
    });

    it('[PS-CAP4] levelCapabilityExcess is empty when granted ⊆ offered effectively', () => {
      assert.deepEqual(ps.levelCapabilityExcess('read', 'read'), []);
      assert.deepEqual(ps.levelCapabilityExcess('read', 'manage'), []); // narrower
      assert.deepEqual(ps.levelCapabilityExcess('create-only', 'contribute'), []); // contribute ⊇ create-only
      assert.deepEqual(ps.levelCapabilityExcess('none', 'read'), []); // grants nothing
      assert.deepEqual(ps.levelCapabilityExcess(undefined, 'read'), []); // no grant at all
    });

    it('[PS-CAP5] create-only vs read is a MUTUAL mask (each grants what the other forbids)', () => {
      // create-only adds create; read adds read. Neither ⊆ the other.
      assert.deepEqual(ps.levelCapabilityExcess('create-only', 'read'), ['create']);
      assert.deepEqual(ps.levelCapabilityExcess('read', 'create-only'), ['read']);
    });
  });

  describe('[PSET-F] feature restrictions', () => {
    it('[FPWH1] isFeatureForbidden is true only for a matching "forbidden" entry in an array', () => {
      const perms = [{ streamId: 'health', level: 'read' }, { feature: 'webhooks', setting: 'forbidden' }];
      assert.equal(ps.isFeatureForbidden(perms, 'webhooks'), true);
      assert.equal(ps.isFeatureForbidden([{ feature: 'webhooks', setting: 'allowed' }], 'webhooks'), false);
      assert.equal(ps.isFeatureForbidden([{ feature: 'selfRevoke', setting: 'forbidden' }], 'webhooks'), false);
      assert.equal(ps.isFeatureForbidden(perms, 'secretSharing'), false);
      assert.equal(ps.isFeatureForbidden([], 'webhooks'), false);
      assert.equal(ps.isFeatureForbidden(undefined, 'webhooks'), false);
      assert.equal(ps.isFeatureForbidden(null, 'webhooks'), false);
      assert.equal(ps.isFeatureForbidden({ feature: 'webhooks', setting: 'forbidden' }, 'webhooks'), false);
      assert.equal(ps.isFeatureForbidden([null, 'webhooks'], 'webhooks'), false);
      assert.deepEqual([...ps.INHERITED_RESTRICTION_FEATURES], ['secretSharing', 'webhooks', 'accessCreation']);
    });
  });

  describe('[PSETP] feature permission names', () => {
    const KNOWN = ['selfRevoke', 'secretSharing', 'webhooks', 'accessCreation', 'selfAudit', 'relationshipReach'];

    it('[FPN1] the set is exactly the six names; the inherited restrictions are among them', () => {
      assert.deepEqual([...ps.FEATURE_PERMISSION_NAMES], KNOWN);
      for (const name of ps.INHERITED_RESTRICTION_FEATURES) {
        assert.ok(ps.FEATURE_PERMISSION_NAMES.includes(name), name);
      }
      for (const name of KNOWN) assert.equal(ps.isKnownFeatureName(name), true, name);
      for (const name of ['webhook', 'forcedStreams', '', null, 3]) assert.equal(ps.isKnownFeatureName(name), false, String(name));
    });

    it('[FPN2] `knownFeaturesOnly` refuses an unknown name with its index and the known names, in consent form too', () => {
      const input = [{ streamId: 'diary', level: 'read' }, { feature: 'webhook', setting: 'forbidden' }];
      const expected = /invalid permission at index 1: unknown feature 'webhook' \(known features: selfRevoke, secretSharing, webhooks, accessCreation, selfAudit, relationshipReach\)/;
      assert.throws(() => ps.normalizePermissions(input, { knownFeaturesOnly: true }), expected);
      assert.throws(() => ps.normalizePermissions(input, { consent: true, knownFeaturesOnly: true }), expected);
      assert.throws(() => ps.normalizePermissions([{ feature: 'webhook', setting: 'allowed' }], { consent: true, knownFeaturesOnly: true }),
        /unknown feature 'webhook'/);
      for (const feature of KNOWN) {
        for (const setting of ['forbidden', 'allowed']) {
          assert.deepEqual(ps.normalizePermissions([{ feature, setting }], { knownFeaturesOnly: true }), [{ feature, setting }]);
        }
      }
    });

    it('[FPN3] without the option an unknown name passes and stays a feature entry, in a merge too', () => {
      const stored = { feature: 'webhook', setting: 'forbidden' };
      assert.deepEqual(ps.normalizePermissions([stored]), [stored]);
      assert.deepEqual(ps.normalizePermissions([stored], { consent: true }), [{ ...stored, mandatory: true }]);
      assert.equal(ps.isFeaturePermission(stored), true);
      // A meet drops unclassified entries: a stored unknown name must stay classified as a feature.
      const merged = ps.mergeStreamPermissions(
        [{ streamId: 'diary', level: 'read' }, stored],
        [{ streamId: 'diary', level: 'read' }],
        'meet');
      assert.deepEqual(merged.permissions, [{ streamId: 'diary', level: 'read' }, stored]);
    });

    it('[FPN4] `forcedStreams` is not a name that can be submitted', () => {
      assert.throws(() => ps.normalizePermissions([{ feature: 'forcedStreams', setting: 'forbidden' }], { knownFeaturesOnly: true }),
        /unknown feature 'forcedStreams'/);
    });

    it('[FPN5] the message builder and the finder name the entry; a held name is not reported', () => {
      assert.equal(ps.unknownFeatureMessage('webhook'),
        'Unknown feature permission "webhook". Known features: selfRevoke, secretSharing, webhooks, accessCreation, selfAudit, relationshipReach.');
      const perms = [{ streamId: 'a', level: 'read' }, { feature: 'selfAudit', setting: 'forbidden' }, { feature: 'webhook', setting: 'forbidden' }];
      assert.deepEqual(ps.findUnknownFeature(perms), { index: 2, feature: 'webhook' });
      assert.equal(ps.findUnknownFeature(perms, new Set(['webhook'])), null);
      assert.equal(ps.findUnknownFeature(perms.slice(0, 2)), null);
      assert.equal(ps.findUnknownFeature('not an array'), null);
      assert.equal(ps.findUnknownFeature([null, 'x', { feature: 3 }]), null);
    });

    it('[FPNK] `withoutUnknownFeatures` drops the feature entries with an unknown name only', () => {
      const perms = [
        { streamId: 'a', level: 'read' },
        { feature: 'webhook', setting: 'forbidden' },
        { feature: 'webhooks', setting: 'forbidden' },
        { feature: 'forcedStreams', setting: 'forbidden' },
        { streamId: 'b', level: 'none' },
      ];
      assert.deepEqual(ps.withoutUnknownFeatures(perms), [
        { streamId: 'a', level: 'read' },
        { feature: 'webhooks', setting: 'forbidden' },
        { streamId: 'b', level: 'none' },
      ]);
      assert.equal(perms.length, 5, 'input left as it was');
    });
  });
});
