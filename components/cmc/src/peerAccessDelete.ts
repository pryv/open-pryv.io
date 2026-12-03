/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: delete, on the counterparty's platform, an access this core
 * made through a grant (a group member's access on a patient's core).
 *
 * `accesses.delete` takes the access's current id: once the account owner has
 * updated the access there, the id this core recorded (its base) is refused
 * with 409 `stale-resource`, whose `data.currentSerial` names the current one.
 * The base designates the access whatever its serial, and an access must not
 * outlive its end because it was renamed: it is deleted under its current id.
 * It ends an access: sent whatever `cmc.allowedPeerHosts` says of the platform.
 */

import * as outbound from './outbound.ts';
import { accessBaseId, serializeAccessRef } from 'business/src/accesses/refs.ts';
import type { OutboundDeps } from './_types.ts';

// An update landing between the answer and the next call is followed again.
const MAX_STALE_RETRIES = 3;

/** The serial a 409 `stale-resource` names, or null for any other answer. */
function currentSerialOf (r: outbound.DeliverResult): number | null {
  if (r.ok || r.reason !== 'http-4xx' || r.status !== 409) return null;
  const error = (r.body as { error?: { id?: unknown; data?: { currentSerial?: unknown } } } | null | undefined)?.error;
  const serial = error?.id === 'stale-resource' ? error.data?.currentSerial : null;
  return typeof serial === 'number' && Number.isInteger(serial) && serial >= 1 ? serial : null;
}

/** Same contract as `requestPeer` (throws when the endpoint or the id does not parse). */
async function deletePeerAccess (params: { apiEndpoint: string; accessId: string; deps: () => OutboundDeps }): Promise<outbound.DeliverResult> {
  const { apiEndpoint, accessId, deps } = params;
  const base = accessBaseId(accessId);
  if (base == null) throw new Error('cmc/peerAccessDelete: not an access id');
  const send = async (id: string): Promise<outbound.DeliverResult> =>
    await outbound.requestPeer({ apiEndpoint, method: 'DELETE', path: 'accesses/' + encodeURIComponent(id), purpose: 'revocation', deps: deps() });
  let result = await send(base);
  for (let i = 0; i < MAX_STALE_RETRIES; i++) {
    const serial = currentSerialOf(result);
    if (serial == null) break;
    result = await send(serializeAccessRef({ base, serial }));
  }
  return result;
}

export { deletePeerAccess };
