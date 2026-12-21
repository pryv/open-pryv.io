/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The launch context an OAuth session carries (`clientData.oauth.launch`,
 * server-owned) is stored for the extension's hooks: they decide what is said
 * of it. On the wire it is shown to the account's personal access only; any
 * other caller (the session itself, an access it created and its holder, an
 * app listing the accesses it manages) reads the access without it.
 */

type ClientDataLike = { oauth?: { launch?: unknown } & Record<string, unknown> } & Record<string, unknown>;

/** True when this clientData carries a launch. */
export function hasOAuthLaunch (clientData: unknown): boolean {
  return (clientData as ClientDataLike | null | undefined)?.oauth?.launch != null;
}

/**
 * A copy of `clientData` without `oauth.launch` (the other `oauth` members
 * kept). Never mutates the input (which may be a cached storage row).
 */
export function withoutOAuthLaunch (clientData: unknown): unknown {
  if (!hasOAuthLaunch(clientData)) return clientData;
  const cd = clientData as ClientDataLike;
  const { launch: _launch, ...oauth } = cd.oauth!;
  return { ...cd, oauth };
}

/**
 * The wire form of an access for a caller: `wire.clientData` without the
 * launch unless the caller is a personal access. `wire` is a freshly composed
 * wire object (its own `clientData` reference is replaced, never edited).
 */
export function launchForCaller<T extends { clientData?: unknown }> (callerIsPersonal: boolean, wire: T): T {
  if (!callerIsPersonal && hasOAuthLaunch(wire.clientData)) wire.clientData = withoutOAuthLaunch(wire.clientData);
  return wire;
}
