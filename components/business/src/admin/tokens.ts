/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createHash, randomBytes } from 'node:crypto';
import { KEYS, checkKeyId, parseJson, isPlainObject, updatePlatformKv } from './store.ts';
import type { AdminStore } from './store.ts';
import { TOKEN_PERMISSIONS } from './permissions.ts';
import type { AdminPermission } from './permissions.ts';
import { readRoleRow, hasActiveGrant, effectivePermissions } from './roles.ts';
import type { RoleRow, PermissionContext } from './roles.ts';
import { STEP_UP_CLOCK_SKEW_MS } from './sessions.ts';
import { readAdminConfig } from './config.ts';
import { coreContext } from './scopes.ts';
import { readLocalPolicy } from './localPolicy.ts';

/**
 * Script tokens: named, expiring bearer credentials for scripts
 * (`Authorization: AdminToken pryv-adm-<43 characters>`), read-only.
 *
 * A token hangs off an account that holds an administrator role (its
 * holder): on each core it gives the permissions that are listed on it, in
 * the in-code allow-list `TOKEN_PERMISSIONS`, and given on that core, now, by
 * the holder's grants under that core's local policy. So a token never
 * exceeds a role, a scope or a local policy, and the holder's role ending
 * (its row deleted, its last grant expired or revoked, `sessions revoke`,
 * which stamps `tokensRevokedAt`: minted up to 60 s after it, the minting
 * core's clock ahead, is refused too) ends the token on every core at the next
 * request.
 *
 * Row: platform KV `admin-token/<sha256(token)>` (listable, replicated, every
 * core reads it locally), `{ v, name, holder, permissions, createdAt,
 * expiresAt, createdBy, createdOn, revokedAt?, revokedBy? }`. The token is
 * answered once at mint and never stored: 256 random bits, so a plain SHA-256
 * is the right tool (codes.ts). No write per request (no "last used"). A
 * revocation keeps the row (so that a later use of the revoked token is
 * recorded); rows ended for more than `SWEEP_AFTER_MS` are deleted by the
 * mint and the revocation (never by a read).
 *
 * The token id (lists, audit records, revocation) is the first 16 hex
 * characters of the hash; a lookup by id is a prefix read.
 */

export const TOKEN_PREFIX = 'pryv-adm-';
const TOKEN_RE = /^pryv-adm-[A-Za-z0-9_-]{43}$/;
export const TOKEN_ID_LENGTH = 16;
const TOKEN_ID_RE = /^[0-9a-f]{16,64}$/;
const NAME_RE = /^[A-Za-z0-9 ._-]{1,64}$/;
export const ROW_VERSION = 1;
/** Most live tokens (neither expired nor revoked) on the platform. */
export const MAX_LIVE_TOKENS = 100;
/** Rows expired or revoked for longer than this are deleted (lazily). */
export const SWEEP_AFTER_MS = 30 * 24 * 3600 * 1000;
export const DAY_MS = 24 * 3600 * 1000;

export type TokenRow = {
  v: number;
  name: string;
  /** The account the token acts for (an account id). */
  holder: string;
  permissions: AdminPermission[];
  createdAt: number;
  expiresAt: number;
  /** The account that minted it. */
  createdBy: string;
  /** The core it was minted on. */
  createdOn: string;
  revokedAt?: number | null;
  /** An account id, or `admin-key`, or `cli`. */
  revokedBy?: string | null;
};

export type TokenState = 'active' | 'expired' | 'revoked' | 'holder-without-role';

export type TokenView = {
  id: string;
  name: string;
  holder: string;
  permissions: AdminPermission[];
  createdAt: number;
  expiresAt: number;
  createdBy: string;
  createdOn: string;
  revokedAt: number | null;
  revokedBy: string | null;
};

/** Why a known token is refused at use (the answer is 404 in every case). */
export type TokenRefusal = 'expired' | 'revoked' | 'ttl-cap' | 'holder';

export function isScriptTokenShape (token: unknown): token is string {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

export function hashScriptToken (token: string): string {
  if (!isScriptTokenShape(token)) throw new Error('hashScriptToken: not a script token');
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function idOfHash (hash: string): string {
  return hash.slice(0, TOKEN_ID_LENGTH);
}

export function isTokenName (name: unknown): name is string {
  return typeof name === 'string' && NAME_RE.test(name);
}

export function isTokenIdInput (id: unknown): id is string {
  return typeof id === 'string' && TOKEN_ID_RE.test(id);
}

const TOKEN_PERMISSION_SET: ReadonlySet<string> = new Set<string>(TOKEN_PERMISSIONS);

/** A stored row as it is, or null when it is not one this release reads (malformed, another version). */
export function parseTokenRow (raw: string | null): TokenRow | null {
  const v = parseJson<unknown>(raw);
  if (!isPlainObject(v) || v.v !== ROW_VERSION) return null;
  if (typeof v.name !== 'string' || typeof v.holder !== 'string' || typeof v.createdBy !== 'string' || typeof v.createdOn !== 'string') return null;
  if (typeof v.createdAt !== 'number' || !Number.isFinite(v.createdAt) || typeof v.expiresAt !== 'number' || !Number.isFinite(v.expiresAt)) return null;
  if (!Array.isArray(v.permissions) || !v.permissions.every((p) => typeof p === 'string')) return null;
  if (v.revokedAt != null && (typeof v.revokedAt !== 'number' || !Number.isFinite(v.revokedAt))) return null;
  if (v.revokedBy != null && typeof v.revokedBy !== 'string') return null;
  return v as unknown as TokenRow;
}

function viewOf (hash: string, row: TokenRow): TokenView {
  return {
    id: idOfHash(hash),
    name: row.name,
    holder: row.holder,
    permissions: [...row.permissions],
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    createdBy: row.createdBy,
    createdOn: row.createdOn,
    revokedAt: row.revokedAt ?? null,
    revokedBy: row.revokedBy ?? null
  };
}

function endOf (row: TokenRow): number {
  return row.revokedAt != null ? Math.min(row.revokedAt, row.expiresAt) : row.expiresAt;
}

function isLive (row: TokenRow, now: number): boolean {
  return row.revokedAt == null && row.expiresAt > now;
}

/**
 * How far the minting core's clock may be ahead of the core that revoked the
 * holder's sessions: a token minted up to this after `tokensRevokedAt` is
 * refused too (the tolerance of the step-up, sessions.ts).
 */
export const CLOCK_TOLERANCE_MS = STEP_UP_CLOCK_SKEW_MS;

/**
 * Whether a holder's role row still gives a token of `row`: an active grant;
 * no stamp of a new row at or after the mint (`sessionsRevokedAt`: a token of
 * a role held before stays dead once the account gets a role again); no
 * `sessions revoke` at or after the mint, with the clock tolerance
 * (`tokensRevokedAt`).
 */
function holderStands (role: RoleRow | null, row: TokenRow, now: number): role is RoleRow {
  if (role == null || !hasActiveGrant(role, now)) return false;
  if (role.sessionsRevokedAt != null && row.createdAt <= role.sessionsRevokedAt) return false;
  return !(typeof role.tokensRevokedAt === 'number' && row.createdAt <= role.tokensRevokedAt + CLOCK_TOLERANCE_MS);
}

/** Whether a token minted now for this holder would already be refused (its sessions were revoked within the tolerance). */
export function holderRecentlyRevoked (role: RoleRow | null, now: number): boolean {
  return typeof role?.tokensRevokedAt === 'number' && now <= role.tokensRevokedAt + CLOCK_TOLERANCE_MS;
}

/** What a core reads to judge a token: its place and local policy, its cap, whether it takes tokens at all. */
export type TokenCoreContext = PermissionContext & { maxTtlMs: number };
export type TokenHereContext = TokenCoreContext & { accept: boolean };

/** This core's context for tokens, from its configuration (the gate, the list and the shell tool read the same). */
export function tokenHereContext (config: { get: (key: string) => unknown }): TokenHereContext {
  const { accept, maxTtlMs } = readAdminConfig(config).scriptTokens;
  return { core: coreContext(config), policy: readLocalPolicy(config), maxTtlMs, accept };
}

/**
 * A row as this core judges it now: refused with a reason, or the permissions
 * it gives here (listed on it, in the allow-list, and given on this core by the
 * holder's grants under this core's policy; possibly none).
 */
function judge (row: TokenRow, role: RoleRow | null, now: number, ctx: TokenCoreContext): { reason: TokenRefusal } | { role: RoleRow; permissions: Set<AdminPermission> } {
  if (row.revokedAt != null) return { reason: 'revoked' };
  if (row.expiresAt <= now) return { reason: 'expired' };
  if (row.expiresAt - row.createdAt > ctx.maxTtlMs) return { reason: 'ttl-cap' };
  if (!holderStands(role, row, now)) return { reason: 'holder' };
  const given = effectivePermissions(role, now, { ...ctx, userId: row.holder }).permissions;
  const permissions = new Set<AdminPermission>();
  for (const p of row.permissions) {
    if (TOKEN_PERMISSION_SET.has(p) && given.has(p as AdminPermission)) permissions.add(p as AdminPermission);
  }
  return { role, permissions };
}

type Stored = { hash: string; row: TokenRow | null };

async function readAll (db: AdminStore): Promise<Stored[]> {
  return (await db.listPlatformKvEntries(KEYS.adminTokenPrefix)).map(({ key, value }) => ({
    hash: key.slice(KEYS.adminTokenPrefix.length),
    row: parseTokenRow(value)
  }));
}

/** Delete the rows ended (expired or revoked) for more than SWEEP_AFTER_MS. Best-effort; answers how many went. */
export async function sweepTokens (db: AdminStore, now: number, stored?: Stored[]): Promise<number> {
  let removed = 0;
  for (const { hash, row } of stored ?? await readAll(db)) {
    if (row == null || endOf(row) + SWEEP_AFTER_MS >= now) continue;
    try {
      await db.deletePlatformKv(KEYS.adminTokenPrefix + hash);
      removed++;
    } catch {
      // the next list or mint tries again
    }
  }
  return removed;
}

export class TokenLimitError extends Error {
  readonly id = 'token-limit-reached';
  constructor () {
    super(`The platform holds ${MAX_LIVE_TOKENS} live script tokens: revoke one before minting another.`);
    this.name = 'TokenLimitError';
  }
}

export type MintedToken = { token: string; view: TokenView };

/**
 * Mint a token. The caller checked the parameters, the holder and this core's
 * configuration; this checks the shapes again and the live-token ceiling
 * (best-effort under concurrent mints: the count is read before the write).
 */
export async function mintToken (db: AdminStore, opts: {
  name: string; holder: string; permissions: readonly AdminPermission[]; now: number; expiresAt: number; createdBy: string; createdOn: string;
}): Promise<MintedToken> {
  if (!isTokenName(opts.name)) throw new Error('mintToken: invalid name');
  checkKeyId('holder id', opts.holder);
  checkKeyId('creator id', opts.createdBy);
  checkKeyId('core id', opts.createdOn);
  if (opts.permissions.length === 0 || !opts.permissions.every((p) => TOKEN_PERMISSION_SET.has(p))) throw new Error('mintToken: a permission outside the allow-list');
  if (!(opts.expiresAt > opts.now)) throw new Error('mintToken: expiry must be in the future');
  const stored = await readAll(db);
  await sweepTokens(db, opts.now, stored);
  if (stored.filter(({ row }) => row != null && isLive(row, opts.now)).length >= MAX_LIVE_TOKENS) throw new TokenLimitError();
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const hash = hashScriptToken(token);
  const row: TokenRow = {
    v: ROW_VERSION,
    name: opts.name,
    holder: opts.holder,
    permissions: [...new Set(opts.permissions)],
    createdAt: opts.now,
    expiresAt: opts.expiresAt,
    createdBy: opts.createdBy,
    createdOn: opts.createdOn
  };
  if (!await db.setPlatformKvIfAbsent(KEYS.adminTokenPrefix + hash, JSON.stringify(row))) throw new Error('mintToken: a row already holds this token');
  return { token, view: viewOf(hash, row) };
}

/**
 * Why a token is not usable on this core: it takes no token (`core-policy`),
 * the row's own state (`revoked`, `expired`, `holder`), its lifetime exceeds
 * this core's cap (`ttl-cap`), or its holder's grants give none of its
 * permissions here (`no-permission`).
 */
export type TokenHereReason = 'core-policy' | 'revoked' | 'expired' | 'holder' | 'ttl-cap' | 'no-permission';
export type TokenHere = { usable: boolean; reason: TokenHereReason | null; permissions: AdminPermission[] };
export type ListedToken = TokenView & { state: TokenState; here?: TokenHere };

/**
 * Every token row, by creation time, with `state` (the row's, the same on
 * every core: `active` = neither expired nor revoked and its holder holds a
 * grant, no `sessions revoke` since the mint) and, with `here`, whether this
 * core takes it now and with which permissions (as its gate judges it).
 * Reads only: rows ended long ago are deleted by the mint and the revocation.
 */
export async function listTokens (db: AdminStore, now: number, here?: TokenHereContext): Promise<ListedToken[]> {
  const out: ListedToken[] = [];
  const roles = new Map<string, RoleRow | null>();
  for (const { hash, row } of await readAll(db)) {
    if (row == null) continue;
    if (!roles.has(row.holder)) roles.set(row.holder, await readHolderRole(db, row.holder));
    const role = roles.get(row.holder) ?? null;
    let state: TokenState;
    if (row.revokedAt != null) state = 'revoked';
    else if (row.expiresAt <= now) state = 'expired';
    else state = holderStands(role, row, now) ? 'active' : 'holder-without-role';
    const listed: ListedToken = { ...viewOf(hash, row), state };
    if (here != null) {
      const judged = judge(row, role, now, here);
      if (!here.accept) listed.here = { usable: false, reason: 'core-policy', permissions: [] };
      else if ('reason' in judged) listed.here = { usable: false, reason: judged.reason, permissions: [] };
      else if (judged.permissions.size === 0) listed.here = { usable: false, reason: 'no-permission', permissions: [] };
      else listed.here = { usable: true, reason: null, permissions: [...judged.permissions] };
    }
    out.push(listed);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

async function readHolderRole (db: AdminStore, holder: string): Promise<RoleRow | null> {
  try {
    return await readRoleRow(db, holder);
  } catch {
    return null; // an id no key may hold
  }
}

export type RevokeOutcome =
  | { outcome: 'revoked' | 'already-revoked'; view: TokenView }
  | { outcome: 'unknown' }
  | { outcome: 'ambiguous'; count: number };

/**
 * Revoke by id (16 to 64 hex characters of the hash): a compare-and-set of
 * the row that adds `revokedAt` / `revokedBy`; the row is kept. Revoking a
 * revoked token changes nothing (`already-revoked`). Then the rows ended for
 * more than SWEEP_AFTER_MS are deleted (best-effort), as at a mint.
 */
export async function revokeToken (db: AdminStore, id: string, opts: { now: number; by: string }): Promise<RevokeOutcome> {
  if (!isTokenIdInput(id)) return { outcome: 'unknown' };
  const matches = await db.listPlatformKvEntries(KEYS.adminTokenPrefix + id);
  if (matches.length === 0) return { outcome: 'unknown' };
  if (matches.length > 1) return { outcome: 'ambiguous', count: matches.length };
  const key = matches[0].key;
  const hash = key.slice(KEYS.adminTokenPrefix.length);
  type Revoked = { outcome: 'revoked' | 'already-revoked'; row: TokenRow };
  const done = await updatePlatformKv<Revoked>(db, key, (raw) => {
    const row = parseTokenRow(raw);
    if (row == null) return null;
    if (row.revokedAt != null) return { next: raw, result: { outcome: 'already-revoked', row } };
    const next: TokenRow = { ...row, revokedAt: opts.now, revokedBy: opts.by };
    return { next: JSON.stringify(next), result: { outcome: 'revoked', row: next } };
  });
  if (done == null) return { outcome: 'unknown' };
  try {
    await sweepTokens(db, opts.now);
  } catch {
    // the next mint or revocation sweeps again
  }
  return { outcome: done.result.outcome, view: viewOf(hash, done.result.row) };
}

export type ResolvedToken = {
  id: string;
  name: string;
  holder: string;
  role: RoleRow;
  /** Listed on the token, in the allow-list and given on this core now by the holder's grants. */
  permissions: Set<AdminPermission>;
};

export type TokenResolution =
  | { ok: true; token: ResolvedToken }
  | { ok: false; reason: TokenRefusal; id: string; name: string; holder: string };

/**
 * A token as this core reads it now: null for a value that names no row this
 * release reads (the caller logs it, records nothing); else refused with a
 * reason, or its permissions here (`ctx`: this core and its local policy,
 * `maxTtlMs`: this core's cap on a token's lifetime, whatever core minted it).
 */
export async function resolveScriptToken (db: AdminStore, token: unknown, now: number, ctx: TokenCoreContext): Promise<TokenResolution | null> {
  if (!isScriptTokenShape(token)) return null;
  const hash = hashScriptToken(token);
  const row = parseTokenRow(await db.getPlatformKv(KEYS.adminTokenPrefix + hash));
  if (row == null) return null;
  const known = { id: idOfHash(hash), name: row.name, holder: row.holder };
  // The row's own end first: no read of the holder's role for a token already over.
  const role = row.revokedAt != null || row.expiresAt <= now ? null : await readHolderRole(db, row.holder);
  const judged = judge(row, role, now, ctx);
  if ('reason' in judged) return { ok: false, reason: judged.reason, ...known };
  return { ok: true, token: { ...known, role: judged.role, permissions: judged.permissions } };
}
