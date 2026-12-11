/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { MethodContext as MethodContextClass } from 'business/src/MethodContext.ts';
import type { MethodContext } from 'business/src/MethodContext.ts';
import { factory as errors, APIError } from 'errors';
import { pubsub, WEBHOOKS_CREATE, WEBHOOKS_DELETE } from 'messages';
import { prepareScopeQuery, prepareAccessScopeQuery } from './scopeQueryUtils.ts';
import { getLogger } from '@pryv/boiler';

const logger = getLogger('methods:webhook-scopes');

type StoredScopes = Record<string, { kind: string; query: unknown; prepared: unknown }>;

// Validate + prepare a raw webhook scopes map { key -> { kind, query } } into
// the stored form { key -> { kind, query, prepared } }. Stream resolution
// (permission check + recursive expansion) is bound to the access of
// `context`. Throws on an invalid/unauthorized scope.
async function prepareWebhookScopes (context: MethodContext, rawScopes: unknown): Promise<StoredScopes | undefined> {
  if (rawScopes == null) return undefined;
  if (typeof rawScopes !== 'object') throw errors.invalidRequestStructure('"scopes" must be an object of named scopes.');
  const out: StoredScopes = {};
  for (const [key, raw] of Object.entries(rawScopes as Record<string, { kind?: string; query?: unknown }>)) {
    const kind = raw?.kind ?? 'events';
    const query = raw?.query ?? {};
    let prepared;
    if (kind === 'events' || kind === 'streams') {
      prepared = await prepareScopeQuery(context, query as Record<string, unknown>);
    } else if (kind === 'accesses') {
      prepared = await prepareAccessScopeQuery(context, query as Record<string, unknown>);
    } else {
      throw errors.invalidRequestStructure(`scope '${key}': kind '${kind}' is not yet supported`);
    }
    // an own entry whatever the scope name (`out[key] =` would turn
    // `__proto__` into a prototype change and lose the scope)
    ownEntry(out, key, { kind, query, prepared });
  }
  return out;
}

function ownEntry (target: StoredScopes, key: string, value: StoredScopes[string]): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Re-prepare stored scopes against the access of `context` (after the access
 * changed). A scope the access is refused now (an API error below 500: out of
 * reach, unknown stream, invalid) is dropped; the others are resolved again (a
 * narrowed access matches fewer streams). Any other failure (storage, an
 * unexpected error) is thrown: the caller logs it and the stored scopes stay
 * as they are, rather than a passing failure removing them for good.
 */
async function reprepareWebhookScopes (context: MethodContext, stored: StoredScopes, webhookId?: string): Promise<StoredScopes> {
  const kept: StoredScopes = {};
  for (const [key, s] of Object.entries(stored)) {
    try {
      const one = await prepareWebhookScopes(context, { [key]: { kind: s.kind, query: s.query } });
      if (one != null && Object.hasOwn(one, key)) ownEntry(kept, key, one[key]);
    } catch (err) {
      if (!isRefusal(err)) throw err;
      // refused to the access now: dropped (the scope's name and the refusal
      // only, never its query)
      logger.info('webhook ' + (webhookId ?? '?') + ': scope ' + JSON.stringify(key) + ' dropped (' + (err as APIError).id + ')');
    }
  }
  return kept;
}

/** An API error answering the request (4xx), as opposed to a failure of the server. */
function isRefusal (err: unknown): boolean {
  return err instanceof APIError && err.httpStatus < 500;
}

/**
 * A method context holding the access whose token is `token` (a webhook's own
 * access) with its permissions, for preparing its scopes whoever makes the
 * call. Server-side: only the checks that do not belong to a request run
 * (validity and expiry, managing access, revoked DPoP key or OAuth client);
 * no proof of possession, session or custom auth step. Throws an API error
 * when the access cannot be used any more.
 */
async function contextForAccess (source: MethodContext['source'], username: string, token: string, storageLayer: unknown): Promise<MethodContext> {
  const context = new MethodContextClass(source, username, token, null, {}, {}, null);
  context.bypassAccessCache = true;
  // No request addressed the account: the webhook's own access is loaded by
  // the server, whatever alias it carries.
  context.skipAddressBinding = true;
  await context.init();
  await context.retrieveAccessFromToken(storageLayer as Parameters<MethodContext['retrieveAccessFromToken']>[0]);
  await context.checkDpopKeyNotRevoked();
  await context.checkClientNotRevoked();
  if (!context.access!.isPersonal()) await context.access!.loadPermissions();
  return context;
}

type ScopedWebhook = { id: string; accessId: string; scopes?: StoredScopes | null; update: (u: Record<string, unknown>) => Promise<void>; forApi: () => { id: string } };
type WebhooksRepositoryLike = {
  get: (user: { id: string; username: string }, access: { id?: string; isPersonal: () => boolean }) => Promise<ScopedWebhook[]>;
  _findAccess: (user: { id: string; username: string }, accessId: string) => Promise<{ deleted?: unknown; token?: string } | null>;
};

/** Reads the webhooks of one (non-personal) access. */
type AccessWebhooksReader = {
  get: (user: { id: string; username: string }, access: { id: string; isPersonal: () => boolean; isApp: () => boolean }) => Promise<Array<{
    id: string;
    scopes?: StoredScopes | null;
    update: (u: Record<string, unknown>) => Promise<void>;
    forApi: () => Record<string, unknown>;
  }>>;
};

// One pass at a time per user; changes during a pass cost one more pass.
const rescopeInFlight = new Map<string, { again: boolean; running: Promise<void> }>();

/**
 * Resolve the scopes of a user's webhooks again after its stream tree changed
 * (a stream created, moved, trashed or deleted): a scope on a stream covers
 * the children created since. Changed scopes are stored and the running
 * webhook reloaded. An access that can no longer be used is left alone (its
 * update or the fire-time check handles it). A webhook whose scopes fail to
 * resolve for a reason other than a refusal keeps its stored scopes; the pass
 * goes on with the others and then throws the first such error.
 */
async function rescopeUserWebhooks (source: MethodContext['source'], user: { id: string; username: string }, repository: WebhooksRepositoryLike, storageLayer: unknown, onChanged?: OnScopesChanged): Promise<void> {
  const inFlight = rescopeInFlight.get(user.id);
  if (inFlight != null) { inFlight.again = true; return await inFlight.running; }
  const entry = { again: false, running: Promise.resolve() };
  entry.running = (async () => {
    try {
      do {
        entry.again = false;
        await rescopeUserWebhooksOnce(source, user, repository, storageLayer, onChanged);
      } while (entry.again);
    } finally {
      rescopeInFlight.delete(user.id);
    }
  })();
  rescopeInFlight.set(user.id, entry);
  return await entry.running;
}

/** Told of a webhook whose stored scopes a pass changed: the names of the scopes resolved differently or dropped. */
type OnScopesChanged = (hook: { id: string; accessId: string }, scopeNames: string[]) => void;

async function rescopeUserWebhooksOnce (source: MethodContext['source'], user: { id: string; username: string }, repository: WebhooksRepositoryLike, storageLayer: unknown, onChanged?: OnScopesChanged): Promise<void> {
  const hooks = (await repository.get(user, { isPersonal: () => true }))
    .filter((w) => w.scopes != null && Object.values(w.scopes).some((s) => s.kind === 'events' || s.kind === 'streams'));
  const contexts = new Map<string, MethodContext | null>();
  const failures = new FirstFailure();
  for (const hook of hooks) {
    await failures.run(async () => {
      if (!contexts.has(hook.accessId)) {
        const access = await repository._findAccess(user, hook.accessId);
        let ctx: MethodContext | null = null;
        if (access != null && access.deleted == null && typeof access.token === 'string') {
          try { ctx = await contextForAccess(source, user.username, access.token, storageLayer); } catch (err) { ctx = null; }
        }
        contexts.set(hook.accessId, ctx);
      }
      const ctx = contexts.get(hook.accessId);
      if (ctx == null) return;
      const scopes = await reprepareWebhookScopes(ctx, hook.scopes!, hook.id);
      if (canonical(scopes) === canonical(hook.scopes)) return;
      const update: Record<string, unknown> = { scopes };
      if (Object.keys(scopes).length === 0) update.state = 'inactive';
      const changedNames = Object.keys(hook.scopes!).filter((name) => !Object.hasOwn(scopes, name) || canonical(scopes[name]) !== canonical(hook.scopes![name]));
      hook.scopes = scopes;
      await hook.update(update);
      reloadRunningWebhook(user.username, { id: hook.id });
      if (onChanged != null) onChanged(hook, changedNames);
    });
  }
  failures.throwIfAny();
}

/**
 * Resolve the scopes of every stored webhook again, when the webhooks service
 * starts: a webhook is matched on the resolved form stored with its scopes,
 * which an earlier version may have resolved wider than this one does. Same
 * rules as after a stream change of the account (a scope now refused is
 * dropped, a webhook left with none set inactive). Each webhook changed is
 * logged by its id, its access and the names of the changed scopes (never its
 * URL or secret). An account whose webhooks fail to resolve keeps them as
 * stored; the failure is logged and the others are handled.
 */
async function reprepareStoredWebhookScopes (repository: WebhooksRepositoryLike & { getAll: () => Promise<Map<string, Array<{ user: { id: string; username: string } }>>> },
  storageLayer: unknown, log: { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void }): Promise<number> {
  const source: MethodContext['source'] = { name: 'local-delivery', ip: null };
  let changed = 0;
  for (const hooks of (await repository.getAll()).values()) {
    const user = hooks[0]?.user;
    if (user == null) continue;
    try {
      await rescopeUserWebhooks(source, { id: user.id, username: user.username }, repository, storageLayer, (hook, scopeNames) => {
        changed++;
        log.warn('webhook ' + hook.id + ' (access ' + hook.accessId + '): scope(s) ' + JSON.stringify(scopeNames) + ' resolved anew at start');
      });
    } catch (err) {
      log.error('webhook scopes of ' + user.username + ' not resolved anew at start: ' + (err as Error).message);
    }
  }
  log.info(changed + ' webhook(s) with scopes resolved anew at start');
  return changed;
}

/**
 * Runs the per-webhook steps of a pass: a webhook that fails keeps what is
 * stored and the pass goes on with the others; the first failure is thrown
 * once the pass is over (the caller logs it).
 */
class FirstFailure {
  private first: unknown = undefined;
  private failed = false;
  async run (step: () => Promise<void>): Promise<void> {
    try {
      await step();
    } catch (err) {
      if (!this.failed) { this.failed = true; this.first = err; }
    }
  }

  throwIfAny (): void {
    if (this.failed) throw this.first;
  }
}

// JSON with sorted keys: stored scopes (JSONB on PostgreSQL) do not keep key order.
function canonical (value: unknown): string {
  return JSON.stringify(value, (_k, v) => (v != null && typeof v === 'object' && !Array.isArray(v))
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
    : v);
}

/**
 * Resolve the scopes of the webhooks OF one access again after that access's
 * permissions changed: a scope now out of its reach is dropped (a webhook left
 * with none is set inactive), the others are resolved against the narrower
 * access. An access that can no longer be used keeps no scope. Throws when
 * the webhooks cannot be read, or the access fails to load with an error
 * other than an API error (the caller logs it). A webhook that cannot be
 * written, or whose scopes fail to resolve for a reason other than a refusal
 * (see `reprepareWebhookScopes`), keeps what is stored; the others are
 * handled, then the first such error is thrown.
 */
async function rescopeWebhooksOfAccess (source: MethodContext['source'], user: { id: string; username: string },
  access: { id: string; token?: string | null }, repository: AccessWebhooksReader, storageLayer: unknown): Promise<void> {
  const hooks = (await repository.get(user, { id: access.id, isPersonal: () => false, isApp: () => false }))
    .filter((w) => w.scopes != null && Object.keys(w.scopes).length > 0);
  if (hooks.length === 0) return;
  let accessContext: MethodContext | null = null;
  if (typeof access.token === 'string') {
    try {
      accessContext = await contextForAccess(source, user.username, access.token, storageLayer);
    } catch (err) {
      // The access cannot be used any more: no scope is kept. Any other
      // failure leaves the webhooks as they are (thrown to the caller).
      if (!(err instanceof APIError)) throw err;
      accessContext = null;
    }
  }
  const failures = new FirstFailure();
  for (const hook of hooks) {
    await failures.run(async () => {
      const scopes = accessContext == null ? {} : await reprepareWebhookScopes(accessContext, hook.scopes!, hook.id);
      const update: Record<string, unknown> = { scopes };
      if (Object.keys(scopes).length === 0) update.state = 'inactive';
      hook.scopes = scopes;
      await hook.update(update);
      reloadRunningWebhook(user.username, { id: hook.id });
    });
  }
  failures.throwIfAny();
}

/**
 * Have the webhooks service drop its running copy of a webhook and load the
 * stored one. The messages carry the id only: never the secret, nor a URL.
 */
function reloadRunningWebhook (username: string, webhook: { id: string }): void {
  pubsub.webhooks.emit(WEBHOOKS_DELETE, { username, webhook: { id: webhook.id } });
  pubsub.webhooks.emit(WEBHOOKS_CREATE, { username, webhook: { id: webhook.id } });
}

export { prepareWebhookScopes, reprepareWebhookScopes, contextForAccess, reloadRunningWebhook, rescopeUserWebhooks, rescopeWebhooksOfAccess, reprepareStoredWebhookScopes };
export type { StoredScopes };
