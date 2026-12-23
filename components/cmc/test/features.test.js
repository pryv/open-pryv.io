/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: features resolution.
 *
 * [CMCFE] the offer grants each feature unless it sets it to false; the
 * accept may only narrow; the result is always the two booleans.
 */

const assert = require('node:assert/strict');
const { featuresFromOffer, resolveFeatures } = require('../src/features.ts');

const offerContent = (features) => ({ request: features === undefined ? {} : { features } });

describe('[CMCFE] cmc/features', () => {
  it('[FE01] an offer without features grants both', () => {
    for (const content of [offerContent(undefined), offerContent(null), {}, null, undefined, 'x']) {
      assert.deepEqual(featuresFromOffer(content), { chat: true, systemMessaging: true, reach: false }, JSON.stringify(content));
    }
  });

  it('[FE02] an offer with chat false grants no chat', () => {
    assert.deepEqual(featuresFromOffer(offerContent({ chat: false })), { chat: false, systemMessaging: true, reach: false });
    assert.deepEqual(featuresFromOffer(offerContent({ systemMessaging: false, reach: false })), { chat: true, systemMessaging: false, reach: false });
  });

  it('[FE03] the accept narrows: chat false turns off an offered chat', () => {
    const offered = featuresFromOffer(offerContent({ chat: true }));
    assert.deepEqual(resolveFeatures(offered, { chat: false }), { chat: false, systemMessaging: true, reach: false });
    assert.deepEqual(resolveFeatures(offered, { systemMessaging: false, reach: false }), { chat: true, systemMessaging: false, reach: false });
  });

  it('[FE04] the accept never widens: chat true does not turn on a chat the offer turned off', () => {
    const offered = featuresFromOffer(offerContent({ chat: false, systemMessaging: false }));
    assert.deepEqual(resolveFeatures(offered, { chat: true, systemMessaging: true, reach: false }), { chat: false, systemMessaging: false, reach: false });
  });

  it('[FE05] an accept without features gets the offer\'s', () => {
    const offered = featuresFromOffer(offerContent({ chat: false }));
    for (const requested of [null, undefined, {}, 'yes', []]) {
      assert.deepEqual(resolveFeatures(offered, requested), { chat: false, systemMessaging: true, reach: false }, JSON.stringify(requested));
    }
  });

  it('[FE06] unknown keys are dropped and the result is always two booleans', () => {
    const offered = featuresFromOffer(offerContent({ chat: 'no', video: true }));
    assert.deepEqual(offered, { chat: true, systemMessaging: true, reach: false });
    const r = resolveFeatures(offered, { chat: true, video: true, systemMessaging: 0 });
    assert.deepEqual(r, { chat: true, systemMessaging: true, reach: false });
    assert.deepEqual(Object.keys(r).sort(), ['chat', 'reach', 'systemMessaging']);
  });

  it('[RCH1] reach is true only when the offer says true and the accept says true; absent on either side is false', () => {
    const offered = featuresFromOffer(offerContent({ reach: true }));
    assert.equal(offered.reach, true);
    assert.equal(resolveFeatures(offered, { reach: true }).reach, true);
    for (const requested of [null, undefined, {}, { reach: 'yes' }, { reach: 1 }, { chat: true }, { reach: false }]) {
      assert.equal(resolveFeatures(offered, requested).reach, false, JSON.stringify(requested));
    }
    for (const offer of [undefined, {}, { reach: 'true' }, { reach: false }]) {
      const o = featuresFromOffer(offerContent(offer));
      assert.equal(o.reach, false, JSON.stringify(offer));
      assert.equal(resolveFeatures(o, { reach: true }).reach, false, JSON.stringify(offer));
    }
    const { hasReach } = require('../src/features.ts');
    assert.equal(hasReach({ reach: true }), true);
    for (const f of [null, undefined, {}, { reach: 'true' }, { chat: true }]) assert.equal(hasReach(f), false, JSON.stringify(f));
  });

  it('[RCH2] chat and systemMessaging resolve as before whatever reach says', () => {
    const offered = featuresFromOffer(offerContent({ chat: false, reach: true }));
    assert.deepEqual(resolveFeatures(offered, { chat: true, reach: true }), { chat: false, systemMessaging: true, reach: true });
    assert.deepEqual(resolveFeatures(offered, { systemMessaging: false }), { chat: false, systemMessaging: false, reach: false });
  });

  it('[RCHF4] a scope update may turn reach off; reach true or another feature key is refused at write', () => {
    const V = require('../src/validators.ts');
    const base = { newPermissions: [{ streamId: 'sleep', level: 'read' }] };
    assert.equal(V.validate('consent/scope-update-cmc', { features: { reach: false } }).valid, true);
    assert.equal(V.validate('consent/scope-update-cmc', { ...base, features: { reach: false } }).valid, true);
    for (const features of [{ reach: true }, { chat: false }, { reach: false, chat: false }, {}, 'x', { reach: 'false' }]) {
      assert.equal(V.scopeUpdateFeaturesRefused({ features }), true, JSON.stringify(features));
      assert.equal(V.validate('consent/scope-update-cmc', { ...base, features }).valid, false, JSON.stringify(features));
    }
    assert.equal(V.scopeUpdateFeaturesRefused(base), false);
    // request and accept: features.reach must be a boolean
    assert.equal(V.validate('consent/accept-cmc', { capabilityUrl: 'https://a.example.com/x', features: { reach: 'yes' } }).valid, false);
  });
});
