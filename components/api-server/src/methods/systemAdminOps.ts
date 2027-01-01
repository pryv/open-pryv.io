/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createHash, createHmac } from 'node:crypto';
import type { ResultBag } from './_types.ts';
import type { AdminSubject } from 'middleware/src/adminAuth.ts';
import { auditAs, actorOf, inActorTrail, setAuditDetails, wrap } from './helpers/adminAudit.ts';
import { MAX_INVITATION_ROWS, MAX_DESCRIPTION_LENGTH, isValidInvitationDescription, invitationsLimitError } from './helpers/invitationRules.ts';
import type { AdminAuditContext } from './helpers/adminAudit.ts';
import { dnsRecordProblem, recordTypesOf, dnsWriteDiff, storeDnsRecord, removeDnsRecord, zoneWriteGuards, acknowledgementsOf, withoutServerFields, APEX } from './helpers/dnsRecords.ts';
import type { DnsPlatform, DnsRefusal } from './helpers/dnsRecords.ts';
import { readDnsZone } from './helpers/dnsZone.ts';
import type { ZonePlatform } from './helpers/dnsZone.ts';
import { readAdminConfig } from 'business/src/admin/config.ts';
import { isStepUpFresh } from 'business/src/admin/sessions.ts';
import { activeGrants, effectivePermissions } from 'business/src/admin/roles.ts';
import { coreContext } from 'business/src/admin/scopes.ts';
import { readLocalPolicy } from 'business/src/admin/localPolicy.ts';
import { lockdownPermissionRefusal } from 'business/src/admin/lockdown.ts';
import type { AdminPermission } from 'business/src/admin/permissions.ts';
import { ledgerKey } from 'business/src/erasureLedger/index.ts';
import { endpointRefusal } from 'business/src/observability/endpointPolicy.ts';
import { readKeyRoot } from 'business/src/keys/keyRoot.ts';
import { keyRootChangeDeclared, keyRootChangeWriteMessage, KEY_ROOT_CHANGE_WRITE_REFUSED_ID, KEY_ROOT_CHANGE_FORCED_WARNING } from 'business/src/keys/keyRootGuard.ts';
import type { KeyRootKv } from 'business/src/keys/keyRootGuard.ts';
import { forceParam } from './helpers/platformConfigShared.ts';
import { KEY_ROOT_UNSET_MESSAGE } from 'business/src/platformConfig/secrets.ts';
import { holdsPlatformPermission, isKeyLike } from './helpers/ownerGate.ts';
import { APIError, factory as errors } from 'errors';
import { ready } from '@pryv/boiler';
import { getPlatform } from 'platform';
import * as storages from 'storages';

/**
 * Methods of the operations routes reached with an administrator session
 * (routes in routes/system-admin-ops.ts, method ids declared in
 * audit/src/apiMethods/adminOps.ts). The /system gate checked the route's
 * permission and the lockdown step this core's `admin.lockdown`.
 *
 *   system.invitations.list       the invitation tokens (by id: the token's SHA-256, a keyed hash of it for a
 *                                 still usable row seeded from the configuration; never a token)
 *   system.invitations.create     new tokens, answered once
 *   system.invitations.delete     remove one token by id
 *   system.observability.get      the stored telemetry settings (the OTLP headers by count and fingerprint only)
 *   system.observability.set      change them (recent second factor)
 *   system.observability.setHeaders    the OTLP headers, whole map, write-only, bound to the stored endpoint
 *                                 (owner: `config:security`; recent second factor)
 *   system.observability.clearHeaders  remove them (same)
 *   system.dnsRecords.list        the runtime DNS records (the bare domain's `@` row included)
 *   system.dnsRecords.set         add or replace one (recent second factor; the bare
 *                                 domain and a static entry moved to the store: `dns:zone`,
 *                                 refused when this core's lockdown refuses that permission)
 *   system.dnsRecords.delete      remove one (recent second factor; `@`: `dns:zone`, idem)
 *   system.dnsZone.get            what this core's DNS serves (bare domain with sources, static entries, digest)
 *   system.dnsZone.refresh        the same, after this core's DNS reloaded the store rows
 *
 * Audit: each write is recorded without a user (the platform trail), done or
 * refused, and in the acting administrator's own trail; the record names the
 * object and what changed, never a token, a header or a record value, except
 * the bare domain's records: public DNS data, recorded with their values
 * before and after. Reads are not audited.
 */

type Context = AdminAuditContext;
type Platform = DnsPlatform & {
  getAllInvitationTokens: () => Promise<InvitationRow[]>;
  generateInvitationTokens: (count: number, createdBy: string, description: string) => Promise<Array<{ id: string; createdAt: number; createdBy: string; description: string }>>;
  getObservabilityResolution: () => Promise<ObservabilityResolution>;
  setObservabilityValue: (key: string, value: unknown) => Promise<void>;
  setObservabilityHeaders: (headers: Record<string, string>, endpoint: string | null) => Promise<void>;
  deleteObservabilityValue: (key: string) => Promise<void>;
  isStaticEntryName: (name: string) => boolean;
  getRecordedPlatformDomain: () => Promise<string | null>;
};
type InvitationRow = { id: string; createdAt?: number; createdBy?: string; description?: string; consumedAt?: number | null; consumedBy?: string | null };
type ObservabilityYaml = { otlp?: { endpoint?: unknown; headers?: unknown } };
type Origin = 'local' | 'db' | 'default';
type ObservabilityResolution = {
  values: {
    enabled: boolean;
    appName: string;
    logLevel: string;
    otlp: { endpoint: string; headers: Record<string, string>; flushIntervalSeconds: number | null };
  };
  origins: Record<string, Origin>;
  storedHeaders?: { set: boolean; count: number; fingerprint: string | null; bound: boolean; endpointMatches: boolean | null; opens: boolean };
};
type PlatformStore = { deleteInvitationToken: (id: string) => Promise<void>; getObservabilityValue: (key: string) => Promise<string | null> };

/** Most invitation tokens one call creates. */
export const MAX_INVITATIONS_PER_CALL = 100;
export { MAX_INVITATION_ROWS };
const INVITATION_ID_RE = /^[0-9a-f]{64}$/;
const LOG_LEVELS = Object.freeze(['error', 'warn', 'info', 'debug']);
const MAX_ENDPOINT_LENGTH = 2048;
const MAX_APP_NAME_LENGTH = 128;
/** The OTLP headers a write takes (the rules of the SMS endpoint headers). */
const MAX_OTLP_HEADERS = 16;
const MAX_OTLP_HEADER_VALUE = 4096;
const OTLP_HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;

const STEP_UP_MESSAGE = 'This act needs a recent second factor: renew it with POST /system/admin/session/step-up, then repeat the request.';

/** `createdBy` of the rows seeded from `invitationTokens` of the configuration (tokens a person chose). */
const CONFIG_SEED = 'config-seed';
/** First label of the ACME challenge records, written by the platform's certificate renewal. */
const ACME_CHALLENGE_LABEL = '_acme-challenge';

/**
 * The observability settings an administrator session reads and writes, by
 * their name in the answer and their row in the platform store (as
 * `bin/observability.js` writes them).
 */
const OBSERVABILITY_FIELDS = Object.freeze({
  enabled: 'enabled',
  endpoint: 'otlp-endpoint',
  flushIntervalSeconds: 'otlp-flush-interval',
  appName: 'app-name',
  logLevel: 'log-level'
} as const);
type ObservabilityField = keyof typeof OBSERVABILITY_FIELDS;
const OBSERVABILITY_PARAMS: readonly string[] = Object.freeze([...Object.keys(OBSERVABILITY_FIELDS), 'clearHeaders']);

export default async function (systemAPI: { register: (...args: unknown[]) => void }): Promise<void> {
  const config = await ready();
  const platform = async (): Promise<Platform> => await getPlatform() as Platform;
  const platformStore = (): PlatformStore => storages.platformDB as unknown as PlatformStore;

  function extraParams (params: Record<string, unknown>, allowed: readonly string[]) {
    const extra = Object.keys(params).filter((k) => !allowed.includes(k));
    return extra.length > 0 ? errors.invalidParametersFormat('Unknown parameter(s): ' + extra.join(', ') + '.', { parameters: extra }) : null;
  }

  /** An administrator session without a recent second factor (the admin key and the setup session have none to give). */
  function stepUpMissing (subject: AdminSubject | undefined): boolean {
    if (subject == null || isKeyLike(subject) || subject.kind === 'peer') return false;
    // Any other kind than a session cannot prove a second factor.
    if (subject.kind !== 'session') return true;
    // The gate always sets the session row of a session subject: without it, refuse.
    if (subject.session == null) return true;
    return !isStepUpFresh(subject.session, Date.now(), readAdminConfig(config).session.stepUpMs);
  }

  /**
   * Whether the subject holds `permission` platform-wide: the admin key (full
   * scope: break-glass never reaches these routes), or a session with an
   * active grant at scope `platform` that gives it on this core.
   */
  function holdsPlatformWide (subject: AdminSubject | undefined, permission: AdminPermission): boolean {
    if (subject?.kind === 'key') return true;
    if (subject?.kind !== 'session' || subject.role == null) return false;
    const role = subject.role;
    const now = Date.now();
    // No userId: this core's local grants (scope `core:<this core>`) are not mixed in.
    const ctx = { core: coreContext(config), policy: readLocalPolicy(config) };
    return activeGrants(role, now).some((grant) => grant.scope === 'platform' &&
      effectivePermissions({ ...role, grants: [grant] }, now, ctx).permissions.has(permission));
  }

  // --------------------------------------------------------- invitations

  /**
   * The id a row is listed and deleted by. A row's own id is the token's
   * unsalted SHA-256: safe for a random token, but a word list tests it
   * offline for a token a person chose. A still usable row seeded from the
   * configuration is therefore listed under a keyed hash of its id (the
   * erasure ledger's key); null when no key is available (not deletable
   * here: `bin/` or the admin-key routes stay).
   */
  function listedInvitationId (row: InvitationRow): string | null {
    if (row.createdBy !== CONFIG_SEED || row.consumedBy != null || row.consumedAt != null) return row.id;
    try {
      return createHmac('sha256', ledgerKey(config).key).update('invitation-id:' + row.id).digest('hex');
    } catch {
      return null;
    }
  }

  /** A row as listed: who consumed it (an account, on any core) only to a platform-wide reader. */
  function invitationView (row: InvitationRow, showConsumer: boolean) {
    const consumed = row.consumedBy != null || row.consumedAt != null;
    return {
      id: listedInvitationId(row),
      createdAt: row.createdAt ?? null,
      createdBy: row.createdBy ?? null,
      description: row.description ?? '',
      consumed,
      consumedAt: row.consumedAt ?? null,
      ...(showConsumer ? { consumedBy: row.consumedBy ?? null } : {})
    };
  }

  systemAPI.register('system.invitations.list',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      const rows = await (await platform()).getAllInvitationTokens();
      const showConsumer = holdsPlatformWide(context.adminSubject, 'invitations:read');
      result.invitations = rows.map((row) => invitationView(row, showConsumer))
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || ((a.id ?? '') < (b.id ?? '') ? -1 : 1));
    }));

  systemAPI.register('system.invitations.create',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['count', 'description']);
      if (extra != null) return extra;
      const count = params.count ?? 1;
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > MAX_INVITATIONS_PER_CALL) {
        return errors.invalidParametersFormat('`count` must be a whole number from 1 to ' + MAX_INVITATIONS_PER_CALL + '.', { count });
      }
      const description = params.description ?? '';
      if (!isValidInvitationDescription(description)) {
        return errors.invalidParametersFormat('`description` must be a text of at most ' + MAX_DESCRIPTION_LENGTH + ' characters, without control characters.');
      }
      // How many, never the tokens (nor the description: free text).
      setAuditDetails(context, { diff: { count } });
      const store = await platform();
      // Two creations at once may both pass: the count is read first.
      const limitError = invitationsLimitError((await store.getAllInvitationTokens()).length, count);
      if (limitError != null) return limitError;
      const created = await store.generateInvitationTokens(count, actorOf(context.adminSubject), description);
      // Each token once, with the id the list and the deletion use.
      result.invitations = created.map((c) => ({
        token: c.id,
        id: createHash('sha256').update(c.id, 'utf8').digest('hex'),
        createdAt: c.createdAt,
        createdBy: c.createdBy,
        description: c.description
      }));
    }),
    inActorTrail());

  systemAPI.register('system.invitations.delete',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const id = params.id;
      if (typeof id !== 'string' || !INVITATION_ID_RE.test(id)) return errors.unknownResource('invitation token');
      setAuditDetails(context, { target: { invitation: id.slice(0, 16) } });
      const rows = await (await platform()).getAllInvitationTokens();
      // By the id the list answers (a still usable seeded row: its keyed id only).
      const row = rows.find((r) => listedInvitationId(r) === id);
      if (row == null) return errors.unknownResource('invitation token', id);
      // The last stored token gone, registration falls back to `invitationTokens`
      // of the configuration: everyone when it is not set, its static list
      // (never consumed) when it holds tokens. Only `[]` keeps it closed.
      // (Two deletions at once with two rows left both pass: the count is read first.)
      const configured = config.get('invitationTokens');
      const closedWithout = Array.isArray(configured) && configured.length === 0;
      if (!closedWithout && rows.length === 1) {
        return new APIError('invitations-last-token',
          'This is the last invitation token: without it registration would fall back to `invitationTokens` of the configuration ' +
          '(open to anyone when it is not set, its static tokens reusable when it lists some). ' +
          'Create another token first, or set `invitationTokens` to [] to close registration.',
          { httpStatus: 409, data: { id } });
      }
      await platformStore().deleteInvitationToken(row.id);
      result.id = id;
      result.deleted = true;
    }),
    inActorTrail());

  // ------------------------------------------------------- observability

  /** An endpoint as answered: without credentials in its user part or query (both refused on write). */
  function shownEndpoint (endpoint: string): string | null {
    if (endpoint === '') return null;
    try {
      const url = new URL(endpoint);
      if (url.username !== '' || url.password !== '') { url.username = '***'; url.password = ''; }
      if (url.search !== '') url.search = '?***';
      url.hash = '';
      return url.toString();
    } catch {
      return '***';
    }
  }

  function observabilityView (resolution: ObservabilityResolution) {
    const { values, origins } = resolution;
    const stored = resolution.storedHeaders;
    return {
      enabled: values.enabled,
      endpoint: shownEndpoint(values.otlp.endpoint),
      flushIntervalSeconds: values.otlp.flushIntervalSeconds ?? null,
      appName: values.appName,
      logLevel: values.logLevel,
      // Whether this core sends OTLP headers (the backend's credential); never their names or values.
      headersSet: Object.keys(values.otlp.headers ?? {}).length > 0,
      // The stored headers row: set, how many, a fingerprint, bound to the endpoint it was entered for and
      // whether that is the endpoint in effect on this core (null: unbound); never a name or a value.
      headers: {
        set: stored?.set ?? false,
        count: stored?.count ?? 0,
        fingerprint: stored?.fingerprint ?? null,
        bound: stored?.bound ?? false,
        endpointMatches: stored?.endpointMatches ?? null,
        opensHere: stored?.opens ?? true,
        origin: origins.headers
      },
      origins: {
        enabled: origins.enabled,
        endpoint: origins.endpoint,
        flushIntervalSeconds: origins.flushIntervalSeconds,
        appName: origins.appName,
        logLevel: origins.logLevel,
        headers: origins.headers
      },
      appliesAt: 'restart'
    };
  }

  /** Why a value cannot be stored for a field, or null (null itself removes the stored value). */
  function observabilityProblem (field: ObservabilityField, value: unknown): string | null {
    if (value === null) return null;
    switch (field) {
      case 'enabled':
        return typeof value === 'boolean' ? null : '`enabled` must be true or false.';
      case 'flushIntervalSeconds':
        return typeof value === 'number' && Number.isInteger(value) && value >= 60 && value <= 3600
          ? null
          : '`flushIntervalSeconds` must be a whole number of seconds from 60 to 3600.';
      case 'logLevel':
        return typeof value === 'string' && LOG_LEVELS.includes(value) ? null : '`logLevel` must be one of: ' + LOG_LEVELS.join(', ') + '.';
      case 'appName':
        // eslint-disable-next-line no-control-regex
        return typeof value === 'string' && value.length > 0 && value.length <= MAX_APP_NAME_LENGTH && !/[\u0000-\u001f\u007f]/.test(value)
          ? null
          : '`appName` must be a text of 1 to ' + MAX_APP_NAME_LENGTH + ' characters, without control characters.';
      case 'endpoint': {
        if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ENDPOINT_LENGTH) {
          return '`endpoint` must be a URL of at most ' + MAX_ENDPOINT_LENGTH + ' characters.';
        }
        // The URL parser drops surrounding spaces and inner tabs or line breaks; the stored row would keep them.
        // eslint-disable-next-line no-control-regex
        if (value !== value.trim() || /[\s\u0000-\u001f\u007f]/.test(value)) return '`endpoint` must not hold spaces or control characters.';
        const refusal = endpointRefusal(value);
        if (refusal != null) return '`endpoint`: ' + refusal + '.';
        const url = new URL(value);
        // The credential goes in the OTLP headers (bin/observability.js set-header), never in the URL.
        if (url.username !== '' || url.password !== '') return '`endpoint` must not carry a user name or password: set the credential with `bin/observability.js set-header`.';
        if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) return '`endpoint` must not carry a query or a fragment (the OTLP paths are appended to it).';
        return null;
      }
    }
  }

  systemAPI.register('system.observability.get',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      result.observability = observabilityView(await (await platform()).getObservabilityResolution());
    }));

  systemAPI.register('system.observability.set',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      if ('headers' in params || 'otlp' in params) {
        return errors.invalidParametersFormat('The OTLP headers carry the backend\'s credential: they are set on their own route, ' +
          '`PUT /system/admin/observability/headers` (owner, recent second factor; write-only), or with `bin/observability.js set-header` on a core\'s shell.');
      }
      const extra = extraParams(params, OBSERVABILITY_PARAMS);
      if (extra != null) return extra;
      const fields = (Object.keys(OBSERVABILITY_FIELDS) as ObservabilityField[]).filter((f) => Object.prototype.hasOwnProperty.call(params, f));
      const clearHeaders = params.clearHeaders;
      if (clearHeaders != null && typeof clearHeaders !== 'boolean') return errors.invalidParametersFormat('`clearHeaders` must be true or false.');
      if (fields.length === 0 && clearHeaders !== true) {
        return errors.invalidParametersFormat('Give at least one of: ' + OBSERVABILITY_PARAMS.join(', ') + '.');
      }
      for (const field of fields) {
        const problem = observabilityProblem(field, params[field]);
        if (problem != null) return errors.invalidParametersFormat(problem, { field });
      }
      const p = await platform();
      const before = await p.getObservabilityResolution();
      const after: Record<string, unknown> = {};
      for (const f of fields) after[f] = params[f];
      // Field names and the values written (none is a credential), the headers by their removal only.
      setAuditDetails(context, { diff: { ...beforeOf(before, fields), after, ...(clearHeaders === true ? { headersCleared: true } : {}) } });
      if (stepUpMissing(context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });

      // A new destination must not receive the credential of the old one. The
      // stored rows are what every core loads, whatever this core's own files
      // override: the checks read them, not this core's resolved values.
      const store = platformStore();
      const newEndpoint = fields.includes('endpoint') && params.endpoint !== null
        ? params.endpoint as string
        : null;
      const endpointChanges = newEndpoint != null && storedText(await store.getObservabilityValue(OBSERVABILITY_FIELDS.endpoint)) !== newEndpoint;
      const headersStored = await store.getObservabilityValue('otlp-headers') != null;
      const yamlOtlp = ((config.get('observability') ?? {}) as ObservabilityYaml).otlp ?? {};
      const localHeaders = yamlOtlp.headers != null && typeof yamlOtlp.headers === 'object' && Object.keys(yamlOtlp.headers).length > 0;
      const localEndpoint = typeof yamlOtlp.endpoint === 'string' && yamlOtlp.endpoint !== '';
      // Headers in this core's files, without an endpoint there, go to the stored endpoint.
      // (Other cores' files are not visible here: see the documentation of this route.)
      if (endpointChanges && localHeaders && !localEndpoint) {
        return new APIError('observability-headers-local',
          'This core\'s configuration files set the OTLP headers: they would be sent to the new endpoint. Set the endpoint in the same files instead.',
          { httpStatus: 409 });
      }
      if (endpointChanges && headersStored && clearHeaders !== true) {
        return new APIError('observability-headers-bound',
          'OTLP headers are stored for the current endpoint: they would be sent to the new one. Repeat with `clearHeaders: true` ' +
          '(then set the new backend\'s headers with `bin/observability.js set-header`), or change the endpoint with bin/observability.js.',
          { httpStatus: 409 });
      }

      if (clearHeaders === true) await p.deleteObservabilityValue('otlp-headers');
      for (const f of fields) {
        const row = OBSERVABILITY_FIELDS[f];
        const value = params[f];
        if (value === null) await p.deleteObservabilityValue(row);
        // The reporting interval is stored as text, as bin/observability.js stores it.
        else await p.setObservabilityValue(row, f === 'flushIntervalSeconds' ? String(value) : value);
      }
      result.observability = observabilityView(await p.getObservabilityResolution());
    }),
    inActorTrail());

  /**
   * The refusals of a write of the OTLP headers, in order, or null: the owner
   * (`config:security` at scope platform), a recent second factor, a stored
   * endpoint to bind them to (409 `observability-endpoint-unset`), the key
   * root (409 `platform-config-key-root-unset`: the row is sealed under it),
   * headers in this core's files (409 `observability-headers-local`: they win
   * here). Answers the stored endpoint when none refuses.
   */
  async function headersWriteRefusal (context: Context): Promise<{ refusal: APIError } | { endpoint: string }> {
    if (!holdsPlatformPermission(context.adminSubject, 'config:security')) {
      return { refusal: errors.forbidden('The OTLP headers carry the telemetry backend\'s credential: writing them also needs the permission "config:security" (owner, scope platform).', { permission: 'config:security' }) };
    }
    if (stepUpMissing(context.adminSubject)) return { refusal: errors.forbidden(STEP_UP_MESSAGE, { stepUp: true }) };
    const endpoint = storedText(await platformStore().getObservabilityValue(OBSERVABILITY_FIELDS.endpoint));
    if (endpoint == null || endpoint === '') {
      return {
        refusal: new APIError('observability-endpoint-unset',
          'The OTLP headers are bound to the endpoint they are entered for, and none is stored: set the endpoint first, then the headers.', { httpStatus: 409 })
      };
    }
    let root;
    try { root = readKeyRoot(config); } catch { root = null; }
    if (root == null || root.source !== 'keyRoot') {
      return { refusal: new APIError('platform-config-key-root-unset', KEY_ROOT_UNSET_MESSAGE, { httpStatus: 409 }) };
    }
    const yamlOtlp = ((config.get('observability') ?? {}) as ObservabilityYaml).otlp ?? {};
    if (yamlOtlp.headers != null && typeof yamlOtlp.headers === 'object' && Object.keys(yamlOtlp.headers).length > 0) {
      return {
        refusal: new APIError('observability-headers-local',
          'This core\'s configuration files set the OTLP headers: they win on this core over a stored value. Change them in those files, or write the headers through another core.',
          { httpStatus: 409 })
      };
    }
    return { endpoint };
  }

  /** Why a header map cannot be stored, or null (1 to 16 headers: names an HTTP token, values without control characters). Quotes nothing. */
  function headersProblem (headers: unknown): string | null {
    if (headers == null || typeof headers !== 'object' || Array.isArray(headers)) return '`headers` must be an object of header names to values.';
    const entries = Object.entries(headers as Record<string, unknown>);
    if (entries.length === 0 || entries.length > MAX_OTLP_HEADERS) return '`headers` must hold 1 to ' + MAX_OTLP_HEADERS + ' headers.';
    for (const [name, value] of entries) {
      if (!OTLP_HEADER_NAME_RE.test(name)) return 'a header name must be an HTTP token of 1 to 100 characters (the name is not quoted).';
      // eslint-disable-next-line no-control-regex
      if (typeof value !== 'string' || value.length === 0 || value.length > MAX_OTLP_HEADER_VALUE || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)) {
        return 'a header value must be a text of 1 to ' + MAX_OTLP_HEADER_VALUE + ' characters without control characters (the value is not quoted).';
      }
    }
    return null;
  }

  /** What a record shows of the stored headers: set, count, fingerprint (never a name or a value). */
  function headersRecord (resolution: ObservabilityResolution): Record<string, unknown> {
    const s = resolution.storedHeaders;
    return { set: s?.set ?? false, count: s?.count ?? 0, fingerprint: s?.fingerprint ?? null };
  }

  systemAPI.register('system.observability.setHeaders',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['headers', 'force']);
      if (extra != null) return extra;
      const problem = headersProblem(params.headers);
      if (problem != null) return errors.invalidParametersFormat(problem);
      const force = forceParam(params);
      if (force == null) return errors.invalidParametersFormat('`force` must be `true` or `false`.');
      const p = await platform();
      const before = headersRecord(await p.getObservabilityResolution());
      const checked = await headersWriteRefusal(context);
      if ('refusal' in checked) {
        setAuditDetails(context, { diff: { headers: { before } } });
        return checked.refusal;
      }
      // The headers row is sealed under the key root: during a change, the cores still under the other root cannot open it.
      const duringChange = await keyRootChangeDeclared(platformStore() as unknown as KeyRootKv);
      if (duringChange && !force) {
        setAuditDetails(context, { diff: { headers: { before } } });
        return new APIError(KEY_ROOT_CHANGE_WRITE_REFUSED_ID, keyRootChangeWriteMessage('the OTLP headers', 'repeat with `force: true`'), { httpStatus: 409 });
      }
      await p.setObservabilityHeaders(params.headers as Record<string, string>, checked.endpoint);
      const resolution = await p.getObservabilityResolution();
      setAuditDetails(context, {
        diff: {
          headers: { before, after: headersRecord(resolution) },
          endpoint: shownEndpoint(checked.endpoint),
          ...(duringChange ? { force: true, keyRootChangeDeclared: true } : {})
        }
      });
      result.observability = observabilityView(resolution);
      if (duringChange) result.warnings = [KEY_ROOT_CHANGE_FORCED_WARNING];
    }),
    inActorTrail());

  systemAPI.register('system.observability.clearHeaders',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      if (!holdsPlatformPermission(context.adminSubject, 'config:security')) {
        return errors.forbidden('Removing the OTLP headers also needs the permission "config:security" (owner, scope platform).', { permission: 'config:security' });
      }
      if (stepUpMissing(context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      const p = await platform();
      const before = headersRecord(await p.getObservabilityResolution());
      await p.deleteObservabilityValue('otlp-headers');
      const resolution = await p.getObservabilityResolution();
      setAuditDetails(context, { diff: { headers: { before, after: headersRecord(resolution) } } });
      result.observability = observabilityView(resolution);
    }),
    inActorTrail());

  /** A stored observability row as text (rows are JSON-encoded; a raw text is taken as is). */
  function storedText (raw: string | null): string | null {
    if (raw == null) return null;
    try {
      const value = JSON.parse(raw);
      return typeof value === 'string' ? value : raw;
    } catch {
      return raw;
    }
  }

  /** The values a write replaces, as recorded (the endpoint without credentials). */
  function beforeOf (resolution: ObservabilityResolution, fields: readonly ObservabilityField[]): { before: Record<string, unknown> } {
    const view = observabilityView(resolution) as Record<string, unknown>;
    const before: Record<string, unknown> = {};
    for (const f of fields) before[f] = view[f];
    return { before };
  }

  // ---------------------------------------------------------- DNS records

  /**
   * An ACME challenge record (`_acme-challenge`, `_acme-challenge.<name>`):
   * it gives a certificate for the platform's names from any CA, and the
   * platform's own renewal writes and removes it. Never from a session route.
   */
  function isAcmeChallenge (subdomain: string): boolean {
    return subdomain.split('.')[0].toLowerCase() === ACME_CHALLENGE_LABEL;
  }

  function acmeChallengeRefusal (subdomain: string): APIError {
    return new APIError('dns-name-reserved',
      'ACME challenge records are written by the platform\'s certificate renewal and are not changed from the administration routes: ' +
      'use `bin/dns-records.js` on a core\'s shell or the admin-key route `/reg/records`.',
      { httpStatus: 409, data: { subdomain } });
  }

  systemAPI.register('system.dnsRecords.list',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      const rows = await (await platform()).getAllDnsRecords();
      result.dnsRecords = rows
        .map((r) => ({ subdomain: r.subdomain, records: r.records }))
        .sort((a, b) => (a.subdomain < b.subdomain ? -1 : a.subdomain > b.subdomain ? 1 : 0));
    }));

  /** A guard's refusal as the answer: 400 for a value, else its own id and status. */
  function refusalError (refusal: DnsRefusal): APIError {
    if (refusal.httpStatus === 400) return errors.invalidParametersFormat(refusal.message);
    return new APIError(refusal.id, refusal.message, { httpStatus: refusal.httpStatus, data: refusal.data });
  }

  function zoneRefusal (what: string): APIError {
    return errors.forbidden(what + ' needs the permission `dns:zone` (the owner\'s, at scope platform): ' +
      'it decides the mail, the certificate authorities or the delegation of every name of the platform.', { permission: 'dns:zone' });
  }

  systemAPI.register('system.dnsRecords.set',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, ['subdomain', 'records', 'acknowledge']);
      if (extra != null) return extra;
      const { subdomain } = params;
      // The bare domain's `updatedAt` is the server's: a client's value is never read nor recorded.
      const records = withoutServerFields(subdomain, params.records);
      const apex = subdomain === APEX;
      // The name and the kinds of record, not their values (the bare domain: its values, see below).
      if (typeof subdomain === 'string' && subdomain !== '') {
        setAuditDetails(context, { target: { subdomain: subdomain.slice(0, 256) }, diff: { recordTypes: recordTypesOf(records) } });
      }
      const problem = dnsRecordProblem(subdomain, records);
      if (problem != null) return errors.invalidParametersFormat(problem);
      const acknowledged = acknowledgementsOf(params.acknowledge);
      if (typeof acknowledged === 'string') return errors.invalidParametersFormat(acknowledged);
      const name = subdomain as string;
      // Refused whatever the session: no second factor asked for an act that cannot be done.
      if (isAcmeChallenge(name)) return acmeChallengeRefusal(name);
      const p = await platform();
      // Public DNS data for the bare domain: who changed its records, from what to what.
      const before = apex ? await p.getDnsRecord(APEX) : null;
      const audit = (adopted: boolean) => setAuditDetails(context, { target: { subdomain: name.slice(0, 256) }, diff: dnsWriteDiff({ subdomain: name, records, before, acknowledged, adopted }) });
      audit(false);
      if (apex && !holdsPlatformWide(context.adminSubject, 'dns:zone')) return zoneRefusal('The bare domain\'s records');
      if (apex) {
        const locked = lockdownPermissionRefusal(config, 'dns:zone');
        if (locked != null) return locked;
      }
      let adopted = false;
      if (!apex && await p.getDnsRecord(name) == null) {
        // A new record under a name the platform answers itself (a core id, a
        // service or hosted-site name, a static entry, the issuer label) would
        // take that host. The names as of now, not of the last periodic read.
        await p.refreshPlatformNames();
        if (p.isNameRoutedByPlatform(name)) {
          // A static entry of a core's files: an owner moves it to the store
          // (the file entry still wins on the cores that have it).
          if (p.isStaticEntryName(name)) {
            if (!holdsPlatformWide(context.adminSubject, 'dns:zone')) return zoneRefusal('Moving a static entry of the configuration files to the platform');
            adopted = true;
            audit(true);
            const locked = lockdownPermissionRefusal(config, 'dns:zone');
            if (locked != null) return locked;
          } else {
            return new APIError('dns-name-reserved',
              `The platform answers '${name}' itself (a core, a service, a hosted site, a static entry or the OAuth issuer): a record under it would take that host. ` +
              'If this is intended, write it with `bin/dns-records.js` on a core\'s shell or the admin-key route `/reg/records`.',
              { httpStatus: 409, data: { subdomain: name } });
          }
        }
      }
      if (stepUpMissing(context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      const { refusal, warnings } = await zoneWriteGuards(p, config, name, records as Record<string, unknown>, acknowledged);
      if (refusal != null) return refusalError(refusal);
      const stored = await storeDnsRecord(p, name, records as Record<string, unknown>);
      if (stored === 'held') {
        // The name is a username: recorded by its keyed hash, never in clear.
        setAuditDetails(context, { target: { username: name }, diff: { recordTypes: recordTypesOf(records) } });
        return new APIError('item-already-exists', `An account holds the name '${name}': a record under it would take that account's host.`,
          { httpStatus: 409, data: { subdomain } });
      }
      result.dnsRecord = { subdomain, records };
      if (adopted) result.adopted = true;
      if (warnings.length > 0) result.warnings = warnings;
    }),
    inActorTrail());

  systemAPI.register('system.dnsRecords.delete',
    auditAs('subject'),
    wrap(async (context: Context, params, result: ResultBag) => {
      const subdomain = params.subdomain;
      if (typeof subdomain !== 'string' || subdomain === '' || subdomain.length > 253) return errors.unknownResource('DNS record');
      setAuditDetails(context, { target: { subdomain } });
      if (isAcmeChallenge(subdomain)) return acmeChallengeRefusal(subdomain);
      const p = await platform();
      if (subdomain === APEX) {
        // Back to this core's files (and the generated NS / SOA), type by type.
        setAuditDetails(context, { target: { subdomain: APEX }, diff: { before: await p.getDnsRecord(APEX), after: null } });
        if (!holdsPlatformWide(context.adminSubject, 'dns:zone')) return zoneRefusal('The bare domain\'s records');
        const locked = lockdownPermissionRefusal(config, 'dns:zone');
        if (locked != null) return locked;
      }
      if (stepUpMissing(context.adminSubject)) return errors.forbidden(STEP_UP_MESSAGE, { stepUp: true });
      if (await removeDnsRecord(p, subdomain) === 'unknown') return errors.unknownResource('DNS record', subdomain);
      result.subdomain = subdomain;
      result.deleted = true;
    }),
    inActorTrail());

  /** The zone as this core serves it, with the platform's recorded domain. */
  async function zoneAnswer (refresh: boolean) {
    const p = await platform();
    const zone = await readDnsZone({ refresh, config, platform: async () => p as unknown as ZonePlatform });
    let recordedDomain: string | null = null;
    try {
      recordedDomain = await p.getRecordedPlatformDomain();
    } catch { /* the store did not answer: unknown */ }
    return { ...zone, recordedDomain, domainMismatch: recordedDomain != null && zone.domain !== '' && recordedDomain !== zone.domain };
  }

  systemAPI.register('system.dnsZone.get',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      result.zone = await zoneAnswer(false);
    }));

  systemAPI.register('system.dnsZone.refresh',
    auditAs('subject'),
    wrap(async (_context: Context, params, result: ResultBag) => {
      const extra = extraParams(params, []);
      if (extra != null) return extra;
      result.zone = await zoneAnswer(true);
    }));
}
