/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * PostgreSQL implementation of PlatformDB.
 *
 * Single `platform_kv` table mirroring the rqlite engine's `keyValue`
 * shape (same key namespaces), so platform data migrates between the two
 * engines without transformation. Uniqueness-critical operations rely on
 * the PRIMARY KEY constraint: PostgreSQL is the serialization point.
 *
 * Single-core deployments only: PostgreSQL is not replicated across
 * cores, so multi-core platforms keep the rqlite engine (enforced at
 * boot by config-validation).
 */

import { createRequire } from 'node:module';
import type {
  PlatformEntry,
  AcmeAccount,
  TlsCertificate,
  CoreInfo,
  DnsRecord,
  InvitationTokenInfo,
  PlatformIntegrityReport
} from '../../../interfaces/platformStorage/PlatformDB.ts';
const require = createRequire(import.meta.url);
const { anyCaseLikePattern, TRIMMED_CHARS } = require('../../../interfaces/platformStorage/anyCase.ts') as typeof import('../../../interfaces/platformStorage/anyCase.ts');
const { parseUserRowEntry } = require('../../../interfaces/platformStorage/userRowKey.ts') as typeof import('../../../interfaces/platformStorage/userRowKey.ts');
const { keyPrefixUpperBound } = require('../../../interfaces/platformStorage/keyPrefix.ts') as typeof import('../../../interfaces/platformStorage/keyPrefix.ts');

// The keys starting with the prefix bound as $1, given the bound
// `keyPrefixUpperBound` returns for it as $2.
const KEY_PREFIX_RANGE = 'key COLLATE "C" >= $1 AND key COLLATE "C" < $2';

interface PgQueryResult { rows: Array<Record<string, unknown>>; rowCount?: number | null }
interface DbLike {
  ensureConnect: () => Promise<void>;
  query: (text: string, params?: unknown[]) => Promise<PgQueryResult>;
  withTransaction: <T>(fn: (client: { query: DbLike['query'] }) => Promise<T>) => Promise<T>;
}

type Row = { key: string, value: string };

class DBpostgresql {
  db!: DbLike;
  closed: boolean = false;

  async init (): Promise<void> {
    const { _internals } = require('./_internals.ts');
    this.db = _internals.databasePG;
    await this.db.ensureConnect();
    await this.db.query(
      'CREATE TABLE IF NOT EXISTS platform_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
    );
    // Keys in byte order, for the key ranges of `getUsersUniqueFieldAnyCase`
    // and of the prefix scans (the primary key follows the database
    // collation, which does not).
    // `IF NOT EXISTS` is not atomic across sessions: of two processes booting
    // at once, one may get `duplicate_table` (42P07) once the other created it.
    try {
      await this.db.query(
        'CREATE INDEX IF NOT EXISTS platform_kv_key_c ON platform_kv (key COLLATE "C")'
      );
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== '42P07') throw err;
    }
    this.closed = false;
  }

  // --- Low-level helpers --- //

  async #set (key: string, value: string): Promise<void> {
    await this.db.query(
      `INSERT INTO platform_kv (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, value]
    );
  }

  async #get (key: string): Promise<string | null> {
    const res = await this.db.query('SELECT value FROM platform_kv WHERE key = $1', [key]);
    return res.rows.length === 0 ? null : (res.rows[0].value as string);
  }

  async #delete (key: string): Promise<void> {
    await this.db.query('DELETE FROM platform_kv WHERE key = $1', [key]);
  }

  // The rows whose key starts with `prefix`, exactly: a key range in byte
  // order (index `platform_kv_key_c`), not a LIKE, where `_` and `%` in the
  // prefix would be wildcards.
  async #getWithPrefix (prefix: string): Promise<Row[]> {
    const res = await this.db.query(
      `SELECT key, value FROM platform_kv WHERE ${KEY_PREFIX_RANGE}`,
      [prefix, keyPrefixUpperBound(prefix)]
    );
    return res.rows as Row[];
  }

  // --- PlatformDB interface --- //

  async setUserUniqueField (username: string, field: string, value: string): Promise<void> {
    await this.#set(getUserUniqueKey(field, value), username);
  }

  async setUserUniqueFieldIfNotExists (username: string, field: string, value: string): Promise<boolean> {
    const key = getUserUniqueKey(field, value);
    // Atomic: the INSERT either wins or yields to the existing row; the
    // read-back tells whose username holds the key.
    await this.db.query(
      'INSERT INTO platform_kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [key, username]
    );
    const holder = await this.#get(key);
    return holder === username;
  }

  async deleteUserUniqueField (field: string, value: string): Promise<void> {
    await this.#delete(getUserUniqueKey(field, value));
  }

  async setUserIndexedField (username: string, field: string, value: string): Promise<void> {
    await this.#set(getUserIndexedKey(username, field), value);
  }

  async deleteUserIndexedField (username: string, field: string): Promise<void> {
    await this.#delete(getUserIndexedKey(username, field));
  }

  async getUserIndexedField (username: string, field: string): Promise<string | null> {
    return await this.#get(getUserIndexedKey(username, field));
  }

  async getUsersUniqueField (field: string, value: string): Promise<string | null> {
    return await this.#get(getUserUniqueKey(field, value));
  }

  async getUsersUniqueFieldAnyCase (field: string, value: string): Promise<Array<{ value: string, username: string }>> {
    const prefix = getUserUniqueKey(field, '');
    // The key range of the field's rows in byte order (`COLLATE "C"`, index
    // `platform_kv_key_c`: `0` follows `/`), then ILIKE, which compares
    // letters in any case.
    const res = await this.db.query(
      'SELECT key, value FROM platform_kv WHERE key COLLATE "C" >= $1 AND key COLLATE "C" < $2 ' +
      "AND btrim(substr(key, $3::int), $4) ILIKE $5 ESCAPE '\\'",
      [prefix, prefix.slice(0, -1) + '0', prefix.length + 1, TRIMMED_CHARS, anyCaseLikePattern(value)]
    );
    return (res.rows as Row[]).map((row) => ({ value: row.key.slice(prefix.length), username: row.value }));
  }

  async getAllWithPrefix (prefix: string): Promise<PlatformEntry[]> {
    const rows = await this.#getWithPrefix(prefix);
    return rows.map(parseEntry);
  }

  async getAllForUser (username: string): Promise<PlatformEntry[]> {
    // Unique rows hold their owner as value; indexed rows end their key with it.
    const res = await this.db.query(
      "SELECT key, value FROM platform_kv WHERE (key LIKE 'user-unique/%' AND value = $1) " +
      "OR (key LIKE 'user-indexed/%' AND right(key, length($1) + 1) = '/' || $1)",
      [username]
    );
    return (res.rows as Row[]).map(parseEntry);
  }

  async deleteAll (): Promise<void> {
    await this.db.query('DELETE FROM platform_kv');
  }

  async close (): Promise<void> {
    this.closed = true;
  }

  isClosed (): boolean {
    return this.closed;
  }

  // --- Migration methods --- //

  async exportAll (): Promise<PlatformEntry[]> {
    // Only the two user-field namespaces: a bare 'user' prefix would also
    // match 'user-core/' rows, which parseEntry misreads (no username) and
    // importAll would then corrupt into bogus 'user-indexed/' keys.
    return [
      ...await this.getAllWithPrefix('user-unique/'),
      ...await this.getAllWithPrefix('user-indexed/')
    ];
  }

  async importAll (data: PlatformEntry[]): Promise<void> {
    for (const entry of data) {
      if (entry.isUnique) {
        await this.setUserUniqueField(entry.username, entry.field, entry.value);
      } else {
        await this.setUserIndexedField(entry.username, entry.field, entry.value);
      }
    }
  }

  async clearAll (): Promise<void> {
    await this.deleteAll();
  }

  // --- User-to-core mapping --- //

  async setUserCore (username: string, coreId: string): Promise<void> {
    await this.#set(getUserCoreKey(username), coreId);
  }

  async setUserCoreIfNotExists (username: string, coreId: string): Promise<boolean> {
    const key = getUserCoreKey(username);
    // Atomic claim: the INSERT either wins or yields to the existing row.
    // Claim-or-confirm read-back: unlike a unique field (whose value IS the
    // claimant), a user-core row's value is a coreId, so the only ownership
    // signal is value equality. Return true when the surviving row points at
    // OUR coreId (we won, or an existing self-pointing row already claimed it,
    // which makes retries and pre-existing rows idempotent), false only when
    // it points at a DIFFERENT core.
    await this.db.query(
      'INSERT INTO platform_kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [key, coreId]
    );
    const holder = await this.#get(key);
    return holder === coreId;
  }

  async getUserCore (username: string): Promise<string | null> {
    return await this.#get(getUserCoreKey(username));
  }

  async deleteUserCore (username: string): Promise<void> {
    await this.#delete(getUserCoreKey(username));
  }

  async getAllUserCores (): Promise<Array<{ username: string, coreId: string }>> {
    const rows = await this.#getWithPrefix('user-core/');
    return rows.map((row) => ({
      username: row.key.slice('user-core/'.length),
      coreId: row.value
    }));
  }

  // --- Rows whose value is a core id --- //

  async claimCoreRow (prefix: string, key: string, coreId: string): Promise<boolean> {
    checkKvPrefix('claimCoreRow', prefix);
    // Same claim-or-confirm as setUserCoreIfNotExists.
    await this.db.query(
      'INSERT INTO platform_kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [prefix + key, coreId]
    );
    return (await this.#get(prefix + key)) === coreId;
  }

  async getCoreRow (prefix: string, key: string): Promise<string | null> {
    checkKvPrefix('getCoreRow', prefix);
    return await this.#get(prefix + key);
  }

  async deleteCoreRowIfValue (prefix: string, key: string, coreId: string): Promise<boolean> {
    checkKvPrefix('deleteCoreRowIfValue', prefix);
    const res = await this.db.query('DELETE FROM platform_kv WHERE key = $1 AND value = $2', [prefix + key, coreId]);
    return (res.rowCount ?? 0) > 0;
  }

  async getAllCoreRows (prefix: string): Promise<Array<{ key: string, coreId: string }>> {
    checkKvPrefix('getAllCoreRows', prefix);
    const rows = await this.#getWithPrefix(prefix);
    return rows.map((row) => ({ key: row.key.slice(prefix.length), coreId: row.value }));
  }

  async moveCoreRows (prefix: string, fromCoreId: string, toCoreId: string): Promise<number> {
    checkKvPrefix('moveCoreRows', prefix);
    const res = await this.db.query(
      `UPDATE platform_kv SET value = $3 WHERE ${KEY_PREFIX_RANGE} AND value = $4`,
      [prefix, keyPrefixUpperBound(prefix), toCoreId, fromCoreId]
    );
    return res.rowCount ?? 0;
  }

  // --- Core registration --- //

  async setCoreInfo (coreId: string, info: CoreInfo): Promise<void> {
    await this.#set('core-info/' + coreId, JSON.stringify(info));
  }

  async getCoreInfo (coreId: string): Promise<CoreInfo | null> {
    const value = await this.#get('core-info/' + coreId);
    return value == null ? null : JSON.parse(value);
  }

  async getAllCoreInfos (): Promise<CoreInfo[]> {
    const rows = await this.#getWithPrefix('core-info/');
    return rows.map((row) => JSON.parse(row.value));
  }

  async deleteCoreInfo (coreId: string): Promise<void> {
    await this.#delete('core-info/' + coreId);
  }

  // --- Invitation tokens --- //

  async createInvitationToken (token: string, info: InvitationTokenInfo): Promise<void> {
    await this.#set('invitation/' + token, JSON.stringify(info));
  }

  async getInvitationToken (token: string): Promise<InvitationTokenInfo | null> {
    const value = await this.#get('invitation/' + token);
    return value == null ? null : JSON.parse(value);
  }

  async getAllInvitationTokens (): Promise<Array<InvitationTokenInfo & { id: string }>> {
    const rows = await this.#getWithPrefix('invitation/');
    return rows.map((row) => ({
      id: row.key.slice('invitation/'.length),
      ...JSON.parse(row.value)
    }));
  }

  async updateInvitationToken (token: string, info: InvitationTokenInfo): Promise<void> {
    await this.createInvitationToken(token, info);
  }

  async deleteInvitationToken (token: string): Promise<void> {
    await this.#delete('invitation/' + token);
  }

  /**
   * Mark the token consumed only if it is not already: one conditional
   * UPDATE, so of N concurrent claims exactly ONE reports true.
   */
  async claimInvitationToken (token: string, consumedBy: string, consumedAt: number): Promise<boolean> {
    const res = await this.db.query(
      `UPDATE platform_kv
       SET value = (value::jsonb || jsonb_build_object('consumedBy', $2::text, 'consumedAt', $3::bigint))::text
       WHERE key = $1 AND (value::jsonb ->> 'consumedBy') IS NULL`,
      ['invitation/' + token, consumedBy, consumedAt]
    );
    return (res.rowCount ?? 0) > 0;
  }

  /** Undo a claim, only while it is still held by `consumedBy`. */
  async releaseInvitationToken (token: string, consumedBy: string): Promise<void> {
    await this.db.query(
      `UPDATE platform_kv
       SET value = (value::jsonb - 'consumedBy' - 'consumedAt')::text
       WHERE key = $1 AND (value::jsonb ->> 'consumedBy') = $2`,
      ['invitation/' + token, consumedBy]
    );
  }

  async reassignInvitationConsumer (from: string, to: string): Promise<void> {
    await this.db.query(
      `UPDATE platform_kv
       SET value = (value::jsonb || jsonb_build_object('consumedBy', $2::text))::text
       WHERE key LIKE 'invitation/%' AND (value::jsonb ->> 'consumedBy') = $1`,
      [from, to]
    );
  }

  // --- Integrity (read-only) --- //

  /**
   * Duplicate-key scan with index scans disabled for the transaction, so a
   * corrupted primary-key index cannot hide its own duplicates. PostgreSQL has
   * no cheap built-in structural check (that needs the amcheck extension):
   * `structural` is null.
   */
  async checkStoreIntegrity (): Promise<PlatformIntegrityReport> {
    const res = await this.db.withTransaction(async (client) => {
      await client.query('SET LOCAL enable_indexscan = off');
      await client.query('SET LOCAL enable_indexonlyscan = off');
      await client.query('SET LOCAL enable_bitmapscan = off');
      return client.query('SELECT key, COUNT(*) AS n FROM platform_kv GROUP BY key HAVING COUNT(*) > 1');
    });
    const duplicateKeys = res.rows.map((row) => ({ key: String(row.key), count: Number(row.n) }));
    return { ok: duplicateKeys.length === 0, structural: null, duplicateKeys };
  }

  // --- DNS records --- //

  async setDnsRecord (subdomain: string, records: DnsRecord): Promise<void> {
    await this.#set(getDnsRecordKey(subdomain), JSON.stringify(records));
  }

  async getDnsRecord (subdomain: string): Promise<DnsRecord | null> {
    const value = await this.#get(getDnsRecordKey(subdomain));
    return value == null ? null : JSON.parse(value);
  }

  async getAllDnsRecords (): Promise<Array<{ subdomain: string, records: DnsRecord }>> {
    const rows = await this.#getWithPrefix('dns-record/');
    return rows.map((row) => ({
      subdomain: row.key.slice('dns-record/'.length),
      records: JSON.parse(row.value)
    }));
  }

  async deleteDnsRecord (subdomain: string): Promise<void> {
    await this.#delete(getDnsRecordKey(subdomain));
  }

  // --- ACME account + TLS certs (auto-renewed public certs) --- //

  async setAcmeAccount (account: AcmeAccount): Promise<void> {
    await this.#set(ACME_ACCOUNT_KEY, JSON.stringify(account));
  }

  async getAcmeAccount (): Promise<AcmeAccount | null> {
    const value = await this.#get(ACME_ACCOUNT_KEY);
    return value == null ? null : JSON.parse(value);
  }

  async setCertificate (hostname: string, cert: TlsCertificate): Promise<void> {
    await this.#set(getCertificateKey(hostname), JSON.stringify(cert));
  }

  async getCertificate (hostname: string): Promise<TlsCertificate | null> {
    const value = await this.#get(getCertificateKey(hostname));
    return value == null ? null : JSON.parse(value);
  }

  async listCertificates (): Promise<Array<{ hostname: string, issuedAt: number, expiresAt: number }>> {
    const rows = await this.#getWithPrefix('tls-cert/');
    return rows.map((row) => {
      const cert = JSON.parse(row.value);
      return {
        hostname: row.key.slice('tls-cert/'.length),
        issuedAt: cert.issuedAt,
        expiresAt: cert.expiresAt
      };
    });
  }

  async deleteCertificate (hostname: string): Promise<void> {
    await this.#delete(getCertificateKey(hostname));
  }

  // --- Observability config (optional APM) --- //

  async setObservabilityValue (key: string, value: string): Promise<void> {
    await this.#set(getObservabilityKey(key), value);
  }

  async getObservabilityValue (key: string): Promise<string | null> {
    return await this.#get(getObservabilityKey(key));
  }

  async getAllObservabilityValues (): Promise<Array<{ key: string, value: string }>> {
    const rows = await this.#getWithPrefix('observability/');
    return rows.map((row) => ({
      key: row.key.slice('observability/'.length),
      value: row.value
    }));
  }

  async deleteObservabilityValue (key: string): Promise<void> {
    await this.#delete(getObservabilityKey(key));
  }

  // --- Mail templates (in-process mail delivery) --- //

  async setMailTemplate (type: string, lang: string, part: string, pug: string): Promise<void> {
    await this.#set(getMailTemplateKey(type, lang, part), pug);
  }

  async getMailTemplate (type: string, lang: string, part: string): Promise<string | null> {
    return await this.#get(getMailTemplateKey(type, lang, part));
  }

  async getAllMailTemplates (): Promise<Array<{ type: string, lang: string, part: string, pug: string }>> {
    const rows = await this.#getWithPrefix('mail-template/');
    return rows.map((row) => {
      // key shape: `mail-template/<type>/<lang>/<part>`; segments never
      // contain '/' (guarded by setMailTemplate callers).
      const parts = row.key.split('/');
      return {
        type: parts[1],
        lang: parts[2],
        part: parts[3],
        pug: row.value
      };
    });
  }

  async deleteMailTemplate (type: string, lang: string, part?: string): Promise<void> {
    if (part != null) {
      await this.#delete(getMailTemplateKey(type, lang, part));
      return;
    }
    // Lang-wide delete; explicit prefix per lang so a missing part doesn't
    // accidentally wipe other langs.
    const prefix = 'mail-template/' + type + '/' + lang + '/';
    await this.db.query(
      `DELETE FROM platform_kv WHERE ${KEY_PREFIX_RANGE}`,
      [prefix, keyPrefixUpperBound(prefix)]
    );
  }

  // --- Access-request state --- //

  async setAccessState (key: string, value: unknown, expiresAt: number): Promise<void> {
    await this.#set(getAccessStateKey(key), JSON.stringify({ value, expiresAt }));
  }

  /**
   * Atomic set-if-absent. A single upsert whose DO-UPDATE clause only
   * fires on rows already past their expiresAt: the INSERT wins on a
   * missing key, the conditional UPDATE reclaims an expired row, and a
   * live row leaves rowCount at 0, so of N concurrent callers exactly
   * ONE reports true. Access-state payloads are always JSON written by
   * this class, so the ::jsonb cast on the conflicting row is safe.
   */
  async setAccessStateIfAbsent (key: string, value: unknown, expiresAt: number): Promise<boolean> {
    const res = await this.db.query(
      `INSERT INTO platform_kv (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
       WHERE ((platform_kv.value)::jsonb ->> 'expiresAt')::numeric < $3`,
      [getAccessStateKey(key), JSON.stringify({ value, expiresAt }), Date.now()]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async getAccessState (key: string): Promise<{ value: unknown, expiresAt: number } | null> {
    const storeKey = getAccessStateKey(key);
    const raw = await this.#get(storeKey);
    if (raw == null) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed.expiresAt === 'number' && Date.now() > parsed.expiresAt) {
      // Lazy expire: drop the row so the next call doesn't pay this cost, as
      // read (it may have been written again since).
      await this.replacePlatformKvIfValue(storeKey, raw, null);
      return null;
    }
    return parsed;
  }

  async deleteAccessState (key: string): Promise<void> {
    await this.#delete(getAccessStateKey(key));
  }

  async deleteAccessStateIfValue (key: string, value: string): Promise<boolean> {
    const res = await this.db.query(
      "DELETE FROM platform_kv WHERE key = $1 AND (value::jsonb ->> 'value') = $2",
      [getAccessStateKey(key), value]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async extendAccessStateIfValue (key: string, value: string, expiresAt: number): Promise<boolean> {
    const res = await this.db.query(
      "UPDATE platform_kv SET value = $3 WHERE key = $1 AND (value::jsonb ->> 'value') = $2",
      [getAccessStateKey(key), value, JSON.stringify({ value, expiresAt })]
    );
    return (res.rowCount ?? 0) > 0;
  }

  /**
   * Atomic get-and-delete. A single `DELETE … RETURNING value` locks and
   * removes the row, so of N concurrent consumers of the same key exactly
   * ONE gets the value and the rest get an empty result: the single-use
   * guarantee. Honours the same lazy-expiry as getAccessState.
   */
  async consumeAccessState (key: string): Promise<{ value: unknown, expiresAt: number } | null> {
    const storeKey = getAccessStateKey(key);
    const res = await this.db.query('DELETE FROM platform_kv WHERE key = $1 RETURNING value', [storeKey]);
    if (res.rows.length === 0) return null;
    const parsed = JSON.parse(res.rows[0].value as string);
    if (typeof parsed.expiresAt === 'number' && Date.now() > parsed.expiresAt) return null;
    return parsed;
  }

  async bumpWindowedCounter (key: string, max: number, windowMs: number, now: number): Promise<number | null> {
    const storeKey = 'counter/' + key;
    const fresh = JSON.stringify({ count: 1, windowEndsAt: now + windowMs });
    const res = await this.db.query(
      `INSERT INTO platform_kv (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = CASE
         WHEN (platform_kv.value::jsonb ->> 'windowEndsAt')::bigint <= $3 THEN EXCLUDED.value
         ELSE jsonb_set(platform_kv.value::jsonb, '{count}', to_jsonb((platform_kv.value::jsonb ->> 'count')::bigint + 1))::text END
       WHERE (platform_kv.value::jsonb ->> 'windowEndsAt')::bigint <= $3
          OR (platform_kv.value::jsonb ->> 'count')::bigint < $4`,
      [storeKey, fresh, now, max]
    );
    if ((res.rowCount ?? 0) > 0) return null;
    const row = await this.db.query('SELECT value FROM platform_kv WHERE key = $1', [storeKey]);
    const windowEndsAt = row.rows.length > 0 ? Number(JSON.parse(row.rows[0].value as string).windowEndsAt) : NaN;
    return Number.isFinite(windowEndsAt) ? windowEndsAt : now + 1000;
  }

  async releaseWindowedCounter (key: string): Promise<void> {
    await this.db.query(
      `UPDATE platform_kv SET value = jsonb_set(value::jsonb, '{count}', to_jsonb((value::jsonb ->> 'count')::bigint - 1))::text
       WHERE key = $1 AND (value::jsonb ->> 'count')::bigint > 0`,
      ['counter/' + key]
    );
  }

  async sweepExpiredWindowedCounters (now = Date.now()): Promise<{ removed: number }> {
    const res = await this.db.query(
      'DELETE FROM platform_kv WHERE key LIKE \'counter/%\' AND (value::jsonb ->> \'windowEndsAt\')::bigint <= $1',
      [now]
    );
    return { removed: res.rowCount ?? 0 };
  }

  async sweepExpiredAccessStates (now = Date.now()): Promise<{ removed: number }> {
    const rows = await this.#getWithPrefix('access-state/');
    let removed = 0;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.value);
        if (typeof parsed.expiresAt === 'number' && now > parsed.expiresAt) {
          // As read: a row written again since is kept.
          if (await this.replacePlatformKvIfValue(row.key, row.value, null)) removed++;
        }
      } catch (_) {
        // malformed payload: drop it; safer than leaving rot.
        await this.#delete(row.key);
        removed++;
      }
    }
    return { removed };
  }

  async listExpiredAccessStates (prefix: string, now = Date.now()): Promise<Array<{ key: string, value: unknown }>> {
    if (typeof prefix !== 'string' || prefix.length === 0) {
      throw new Error('listExpiredAccessStates: prefix must be a non-empty string');
    }
    if (prefix.includes('%') || prefix.includes('_')) {
      throw new Error('listExpiredAccessStates: prefix must not contain SQL LIKE wildcards');
    }
    const rows = await this.#getWithPrefix(getAccessStateKey(prefix));
    const out: Array<{ key: string, value: unknown }> = [];
    for (const row of rows) {
      let parsed;
      try {
        parsed = JSON.parse(row.value);
      } catch (_) {
        continue; // malformed: the sweep drops it; nothing actionable here.
      }
      if (typeof parsed.expiresAt === 'number' && now > parsed.expiresAt) {
        // Strip the internal 'access-state/' namespace so callers see the same
        // key they wrote (e.g. 'oauth-code/<code>').
        out.push({ key: row.key.slice('access-state/'.length), value: parsed.value });
      }
    }
    return out;
  }

  // --- Generic cluster-wide key-value (indefinite) --- //

  async setPlatformKv (key: string, value: string): Promise<void> {
    await this.#set(key, value);
  }

  async setPlatformKvIfAbsent (key: string, value: string): Promise<boolean> {
    const res = await this.db.query(
      'INSERT INTO platform_kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [key, value]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async replacePlatformKvIfValue (key: string, expected: string, next: string | null): Promise<boolean> {
    const res = next == null
      ? await this.db.query('DELETE FROM platform_kv WHERE key = $1 AND value = $2', [key, expected])
      : await this.db.query('UPDATE platform_kv SET value = $3 WHERE key = $1 AND value = $2', [key, expected, next]);
    return (res.rowCount ?? 0) > 0;
  }

  async getPlatformKv (key: string): Promise<string | null> {
    return await this.#get(key);
  }

  async deletePlatformKv (key: string): Promise<void> {
    await this.#delete(key);
  }

  async listPlatformKvKeys (prefix: string): Promise<string[]> {
    checkKvPrefix('listPlatformKvKeys', prefix);
    const rows = await this.#getWithPrefix(prefix);
    return rows.map((r) => r.key);
  }

  async listPlatformKvEntries (prefix: string): Promise<Array<{ key: string, value: string }>> {
    checkKvPrefix('listPlatformKvEntries', prefix);
    const rows = await this.#getWithPrefix(prefix);
    return rows.map((r) => ({ key: r.key, value: r.value }));
  }

  async listAllPlatformKvEntries (): Promise<Array<{ key: string, value: string }>> {
    const res = await this.db.query('SELECT key, value FROM platform_kv');
    return (res.rows as Row[]).map((r) => ({ key: r.key, value: r.value }));
  }
}

// `_` and `%` are SQL LIKE wildcards: rejected in the caller's prefix (same
// rule as the rqlite engine; the prefix scans no longer use LIKE, the rule
// stays the methods' contract).
function checkKvPrefix (method: string, prefix: string): void {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new Error(`${method}: prefix must be a non-empty string`);
  }
  if (prefix.includes('%') || prefix.includes('_')) {
    throw new Error(`${method}: prefix must not contain SQL LIKE wildcards`);
  }
}

// --- Key helpers (same namespaces as the rqlite engine) --- //

function parseEntry (entry: Row): PlatformEntry {
  return parseUserRowEntry(entry);
}

function getUserUniqueKey (field: string, value: string) {
  return 'user-unique/' + field + '/' + value;
}

function getUserIndexedKey (username: string, field: string) {
  return 'user-indexed/' + field + '/' + username;
}

function getUserCoreKey (username: string) {
  return 'user-core/' + username;
}

function getDnsRecordKey (subdomain: string) {
  return 'dns-record/' + subdomain;
}

function getCertificateKey (hostname: string) {
  return 'tls-cert/' + hostname;
}

const ACME_ACCOUNT_KEY = 'tls-acme-account';

function getObservabilityKey (key: string) {
  return 'observability/' + key;
}

function getMailTemplateKey (type: string, lang: string, part: string) {
  return 'mail-template/' + type + '/' + lang + '/' + part;
}

function getAccessStateKey (key: string) {
  return 'access-state/' + key;
}

export { DBpostgresql };
