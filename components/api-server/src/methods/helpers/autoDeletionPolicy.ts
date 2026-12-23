/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { timingSafeEqual } from 'node:crypto';
import type { ConfigLike } from '@pryv/boiler';
import { normalizeAutoDeletionConfig } from 'business/src/autoDeletion/config.ts';
import type { AutoDeletionConfig } from 'business/src/autoDeletion/config.ts';
import { resolveLinkKey, resolveIdentityKey, resolveIdentityKeyPrevious } from 'business/src/autoDeletion/state.ts';
import { linkKeyId } from 'business/src/autoDeletion/transfer.ts';
import { readKeyRoot, readKeyRootPrevious } from 'business/src/keys/keyRoot.ts';
import { describeMailCapability, isMailKindSwitchedOnInConfig } from 'business/src/emails/mailCapability.ts';

/**
 * What a holder may set for the auto-deletion of their account on this core,
 * read from the live config (`service.info` and the account methods agree).
 */

export function autoDeletionConfig (config: ConfigLike): AutoDeletionConfig {
  return normalizeAutoDeletionConfig(config.get('account:autoDeletion'));
}

/**
 * Actions a holder may choose: `delete` only where the holder may delete the
 * account themselves (`user-account.delete` lists `personalToken`): nobody
 * schedules what they could not do directly. `transfer` where the core can
 * run one (`transferAvailable`).
 */
export function availableActions (config: ConfigLike): string[] {
  const actions: string[] = [];
  const canDelete = config.get('user-account:delete');
  if (Array.isArray(canDelete) && canDelete.includes('personalToken')) actions.push('delete');
  if (transferAvailable(config)) actions.push('transfer');
  return actions;
}

/**
 * A transfer needs delegation (the beneficiary becomes the account's
 * controller), mail (the beneficiary is reached by mail only), the account
 * app (the claim and decline pages) and a key for the links.
 */
export function transferAvailable (config: ConfigLike): boolean {
  if (config.get('delegation:active') === false) return false;
  if (!describeMailCapability(config).ok) return false;
  // Without the claim mail no transfer can reach its beneficiary.
  if (!isMailKindSwitchedOnInConfig(config, 'accountTransferClaim')) return false;
  const accountApp = config.get('service:account');
  if (typeof accountApp !== 'string' || accountApp === '') return false;
  return transferLinkKey(config) != null;
}

/** Key of the transfer links (null: none can be made). Links are always made with it. */
export function transferLinkKey (config: ConfigLike): Buffer | null {
  return resolveLinkKey(autoDeletionConfig(config).transfer.identitySecretsKey, readKeyRoot(config)?.ikm);
}

/** Id of the link key in effect (`linkKeyId`: recorded with the mails, never the key), null: none. */
export function transferLinkKeyId (config: ConfigLike): string | null {
  const key = transferLinkKey(config);
  return key == null ? null : linkKeyId(key);
}

/**
 * Whether the links this core makes outlive a change of the key root: the
 * identity key they are derived from is dedicated (a pin, or a key of its
 * own), not the root.
 */
export function transferLinksOutliveRoot (config: ConfigLike): boolean {
  const secretsKey = autoDeletionConfig(config).transfer.identitySecretsKey;
  return typeof secretsKey === 'string' && secretsKey.length > 0;
}

/**
 * The keys a transfer link is checked against, in order, without repeats:
 *   1. the key in effect (`transferLinkKey`);
 *   2. while the identity key is a pin (a dedicated key equal to the key the
 *      root in effect derives for it): the link key the root derives, under
 *      which the links mailed before the pin were made (a pin moves the link
 *      key). A dedicated key of its own (not a pin) adds nothing: setting one
 *      takes the links already mailed off the root;
 *   3. while `auth.keyRootPrevious` is set: the key the previous root
 *      derives, under which the links mailed before a change of root were
 *      made;
 *   4. while `identitySecretsKeyPrevious` is set (a re-key of the identities,
 *      `bin/keys.js rekey-envelopes`): the link key derived from it, under
 *      which the links mailed before the re-key were made; and while that
 *      previous key is a pin of a root this configuration holds
 *      (`auth.keyRoot` or `auth.keyRootPrevious`), the link key that root
 *      derives (links mailed before the pin).
 * Empty when no key is available.
 */
export function transferLinkKeys (config: ConfigLike): Buffer[] {
  const keys: Buffer[] = [];
  const add = (key: Buffer | null) => {
    if (key != null && !keys.some((k) => k.equals(key))) keys.push(key);
  };
  add(transferLinkKey(config));
  const rootIkm = readKeyRoot(config)?.ikm;
  const previousRootIkm = readKeyRootPrevious(config)?.ikm;
  const transfer = autoDeletionConfig(config).transfer;
  if (identityKeyIsPin(transfer.identitySecretsKey, rootIkm)) add(resolveLinkKey(null, rootIkm));
  add(resolveLinkKey(null, previousRootIkm));
  const previousIdentity = transfer.identitySecretsKeyPrevious;
  if (typeof previousIdentity === 'string' && previousIdentity.length > 0) {
    add(resolveLinkKey(previousIdentity, null));
    for (const ikm of [rootIkm, previousRootIkm]) {
      if (identityKeyIsPin(previousIdentity, ikm)) add(resolveLinkKey(null, ikm));
    }
  }
  return keys;
}

/**
 * Whether a dedicated identity key is the key the root derives for it (the
 * `pinned` comparison of `bin/keys.js status`): decoded bytes, constant time.
 */
function identityKeyIsPin (secretsKey: unknown, rootIkm: string | undefined): boolean {
  if (typeof secretsKey !== 'string' || secretsKey.length === 0) return false;
  const derived = resolveIdentityKey(null, rootIkm);
  if (derived == null) return false;
  const bytes = Buffer.from(secretsKey, 'base64');
  return bytes.length === derived.length && timingSafeEqual(bytes, derived);
}

/** Key of the beneficiary identity envelopes (null: none can be stored). Every write uses it. */
export function transferIdentityKey (config: ConfigLike): Buffer | null {
  return resolveIdentityKey(autoDeletionConfig(config).transfer.identitySecretsKey, readKeyRoot(config)?.ikm);
}

/**
 * The keys an identity envelope is read with, in order: the key in effect,
 * then `identitySecretsKeyPrevious` while a re-key moves the stored
 * identities (`bin/keys.js rekey-envelopes`). Empty when there is none.
 */
export function transferIdentityKeys (config: ConfigLike): Buffer[] {
  const keys: Buffer[] = [];
  const current = transferIdentityKey(config);
  if (current != null) keys.push(current);
  const previous = resolveIdentityKeyPrevious(autoDeletionConfig(config).transfer.identitySecretsKeyPrevious);
  if (previous != null && !keys.some((k) => k.equals(previous))) keys.push(previous);
  return keys;
}

/** Triggers offered: no inactivity without access tracking (it cannot be measured). */
export function availableTriggers (config: ConfigLike): string[] {
  return config.get('accessTracking:isActive') === false ? ['date'] : ['date', 'inactivity'];
}
