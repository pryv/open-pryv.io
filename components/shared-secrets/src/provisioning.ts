/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Shared secrets — lazy provisioning of the reserved namespace.
 *
 * The root and each per-access substream are created on first use rather than
 * at account creation, so existing accounts pick the feature up without a
 * migration. Provisioning must therefore be reachable from **every** path that
 * touches the namespace, reads included: a consumer whose first action is a
 * listing would otherwise get `unknown-referenced-resource` forever, because
 * the read that needs the stream is also the thing refusing to create it. (The
 * CMC namespace shipped that exact gap and had to be fixed after a live
 * integration hit it.)
 *
 * Creates go through `mall.streams.create` directly, bypassing the api-server
 * middleware — the guards that reject hand-made writes into this namespace
 * would otherwise reject the plugin provisioning its own parents.
 */

import * as C from './constants.ts';

type StreamCreateParams = {
  id: string;
  parentId: string | null;
  name: string;
  clientData?: Record<string, unknown>;
  createdBy?: string;
  modifiedBy?: string;
};

type MallStreamsOnly = {
  streams: { create (userId: string, params: StreamCreateParams): Promise<unknown> };
};

type ProvisionLogger = {
  debug?: (msg: string, meta?: unknown) => void;
  warn?: (msg: string, meta?: unknown) => void;
};

function isAlreadyExistsError (err: unknown): boolean {
  if (err == null) return false;
  const e = err as { message?: string; id?: string; data?: { id?: string } };
  const msg = String(e.message || err);
  if (msg.includes('already exists') || msg.includes('item-already-exists')) return true;
  if (e.id === 'item-already-exists') return true;
  if (e.data?.id === 'item-already-exists') return true;
  return false;
}

/**
 * Ensure the reserved root exists, plus the substream of `accessId` when given.
 * Idempotent: "already exists" is the normal outcome and is not an error.
 * Returns the ids actually created.
 */
async function ensureStreams (params: {
  mall: MallStreamsOnly;
  userId: string;
  accessId?: string | null;
  logger?: ProvisionLogger;
}): Promise<string[]> {
  const { mall, userId, accessId, logger } = params;
  const wanted: StreamCreateParams[] = [
    { id: C.NS, parentId: null, name: 'Shared secrets' }
  ];
  if (accessId != null) {
    wanted.push({
      id: C.streamIdForAccess(accessId),
      parentId: C.NS,
      name: 'Shared secrets of ' + accessId
    });
  }

  const created: string[] = [];
  for (const stream of wanted) {
    const payload: StreamCreateParams = {
      ...stream,
      clientData: { sharedSecrets: { kind: 'reserved', autoProvisioned: true } }
    };
    if (accessId != null) {
      payload.createdBy = accessId;
      payload.modifiedBy = accessId;
    }
    try {
      await mall.streams.create(userId, payload);
      created.push(stream.id);
      logger?.debug?.('shared-secrets: provisioned stream', { userId, streamId: stream.id });
    } catch (err) {
      if (isAlreadyExistsError(err)) continue;
      logger?.warn?.('shared-secrets: failed to provision stream', {
        userId,
        streamId: stream.id,
        error: err instanceof Error ? err.message : String(err)
      });
      throw err;
    }
  }
  return created;
}

/** Every stream id a `streams` query parameter references, in any of its shapes. */
function collectQueriedStreamIds (streams: unknown, into: string[] = []): string[] {
  if (streams == null) return into;
  if (typeof streams === 'string') {
    into.push(streams);
    return into;
  }
  if (Array.isArray(streams)) {
    for (const entry of streams) collectQueriedStreamIds(entry, into);
    return into;
  }
  if (typeof streams === 'object') {
    const q = streams as Record<string, unknown>;
    if (typeof q.streamId === 'string') into.push(q.streamId);
    for (const key of ['any', 'all', 'not']) {
      if (q[key] != null) collectQueriedStreamIds(q[key], into);
    }
  }
  return into;
}

// The data-access layer resolves `:local:<id>` to the local stream `<id>`:
// a read naming the namespace with that prefix reaches it as well.
const LOCAL_STORE_PREFIX = ':local:';

/** Whether `id` names the namespace, whatever its local-store prefix. */
function namesNamespace (id: unknown): boolean {
  if (typeof id !== 'string') return false;
  let canonical = id;
  while (canonical.startsWith(LOCAL_STORE_PREFIX)) canonical = canonical.slice(LOCAL_STORE_PREFIX.length);
  return C.isSharedSecretStreamId(canonical);
}

/** True when a `streams` query parameter reaches into this namespace. */
function queryTouchesNamespace (streams: unknown): boolean {
  return collectQueriedStreamIds(streams).some(namesNamespace);
}

/**
 * Middleware that provisions the namespace when a READ reaches into it.
 *
 * This is the half the CMC namespace originally missed: an access whose first
 * action is "list my outstanding secrets" would otherwise get
 * `unknown-referenced-resource` forever, because the read that needs the stream
 * is also the thing refusing to create it. Best-effort — a provisioning failure
 * must not turn a read into an error, so it is logged and the chain continues.
 */
function createEnsureStreamsOnReadHook (deps: {
  mall: MallStreamsOnly;
  logger?: ProvisionLogger;
}) {
  return async function sharedSecretsEnsureOnRead (
    context: { user?: { id?: string }; access?: { id?: string } },
    params: { streams?: unknown; id?: unknown; parentId?: unknown },
    result: unknown,
    next: (err?: unknown) => void
  ) {
    const userId = context?.user?.id;
    const accessId = context?.access?.id;
    const touches = queryTouchesNamespace(params?.streams) ||
      namesNamespace(params?.id) ||
      namesNamespace(params?.parentId);
    if (!touches || userId == null) return next();
    try {
      await ensureStreams({ mall: deps.mall, userId, accessId, logger: deps.logger });
    } catch (err) {
      deps.logger?.warn?.('shared-secrets: read-path provisioning failed', {
        userId,
        error: err instanceof Error ? err.message : String(err)
      });
    }
    next();
  };
}

export {
  ensureStreams,
  createEnsureStreamsOnReadHook,
  collectQueriedStreamIds,
  queryTouchesNamespace,
  isAlreadyExistsError
};
export type { MallStreamsOnly, ProvisionLogger, StreamCreateParams };
