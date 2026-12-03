/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * Loaded before the suites (.mocharc.cjs): a counterparty verifier standing
 * for the one a core wires (business/src/outbound/peerIdentity.ts), for the
 * suites whose deps carry none. It takes every well-formed claim on the
 * endpoint it is given. The suites of the identity check itself pass their
 * own, or unset it (`setVerifierForTests(null)`) and restore it with
 * `configureTestVerifier()`.
 */

const { setVerifierForTests, setGrantConfirmerForTests } = require('../src/counterpartyIdentity.ts');
const { setPeerPolicyForTests } = require('../src/peerHostGate.ts');
const { allowAllPeers } = require('business/src/outbound/peerAllowList.ts');
const { endpointIdentity } = require('business/src/outbound/peerIdentity.ts');

async function acceptingVerifier ({ claimed, endpoint, hostCandidates }) {
  const host = typeof claimed?.host === 'string' ? claimed.host : (hostCandidates ?? [])[0];
  const id = endpointIdentity(endpoint);
  if (typeof claimed?.username !== 'string' || typeof host !== 'string' || id == null) {
    return { ok: false, reason: 'unverified', cause: 'invalid-claim', detail: { cause: 'invalid-claim' } };
  }
  return { ok: true, identity: { username: claimed.username.toLowerCase(), host }, endpointIdentity: id, via: 'local' };
}

/** Stands for the requester-side grant check (access-info read): every grant is this account's. */
async function acceptingGrantConfirmer () {
  return { ok: true };
}

function configureTestVerifier () {
  setVerifierForTests(acceptingVerifier);
  setGrantConfirmerForTests(acceptingGrantConfirmer);
  // No restriction on the counterparty platforms, as with the key unset.
  setPeerPolicyForTests(allowAllPeers);
}

configureTestVerifier();

export { acceptingVerifier, acceptingGrantConfirmer, configureTestVerifier };
