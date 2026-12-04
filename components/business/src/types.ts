/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('node:url');
// components/business/src → repo root (anchor for repo-root-relative file:// URLs)
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const { fromCallback, jsonValidator } = require('utils');
const { getLogger } = require('@pryv/boiler');
let defaultTypes = require('./types/event-types.default.json');
const errors = require('./types/errors.ts');
const SeriesRowType = require('./types/series_row_type.ts').default;
const BasicType = require('./types/basic_type.ts').default;
const ComplexType = require('./types/complex_type.ts').default;
const SERIES_PREFIX = 'series:';
const { isIP } = require('node:net');
const { lookup: dnsLookupCallback } = require('node:dns');
const { request: httpsRequest } = require('node:https');
const { isRefusedAddress, stripBrackets } = require('./webhooks/destination.ts');

// The version baked into the repo. Captured before any remote merge so we can
// always report which dictionary is actually in effect.
const EMBEDDED_VERSION: string | null = defaultTypes.version ?? null;

// How long a single dictionary fetch may run before it is aborted. A boot that
// awaits the first attempt must not hang forever on an unreachable endpoint.
const FETCH_TIMEOUT_MS = 30000;

// Load state of the event-types dictionary, exposed so operators can alert on a
// degraded core (see `getEventTypesLoadState`). `everSucceeded` is the security
// pivot: while it is false the published dictionary has never merged, so the API
// must fail closed on unknown types rather than accept them unvalidated.
type EventTypesLoadState = {
  everSucceeded: boolean;
  degraded: boolean;
  source: string | null;
  version: string | null;
  embeddedVersion: string | null;
  lastSuccessAt: number | null;
  lastAttemptAt: number | null;
  lastError: string | null;
};
const loadState: EventTypesLoadState = {
  everSucceeded: false,
  degraded: true,
  source: null,
  version: EMBEDDED_VERSION,
  embeddedVersion: EMBEDDED_VERSION,
  lastSuccessAt: null,
  lastAttemptAt: null,
  lastError: null
};

// Returns a copy of the current dictionary load state. `degraded` is true until
// a remote/file fetch has ever succeeded.
function getEventTypesLoadState (): EventTypesLoadState {
  return { ...loadState };
}

// Test-only: reset the (module-singleton) load state to its pristine, never-loaded
// form so a suite can exercise the degraded/recovery transitions independently of
// what ran before it. Not used in production. Note: this resets the load state
// ONLY, not `defaultTypes`: a previously-merged dictionary stays in effect, so
// this reproduces "degraded" (isDegraded()===true) but not the embedded-only type
// set of a real boot-degraded core.
function _resetEventTypesLoadStateForTests (): void {
  loadState.everSucceeded = false;
  loadState.degraded = true;
  loadState.source = null;
  loadState.version = EMBEDDED_VERSION;
  loadState.lastSuccessAt = null;
  loadState.lastAttemptAt = null;
  loadState.lastError = null;
}

const REFUSED_HOST = 'the host is a private, loopback or link-local address';
// One text for a name that does not resolve and one that resolves to a
// refused address: the load state does not tell which internal names exist.
const REFUSED_NAME = 'the host does not resolve, or resolves to a private, loopback or link-local address';

// Why a URL from the platform store is not fetched, as far as the URL alone
// tells (scheme, credentials, an IP literal), or null. A host name is checked
// by `guardedLookup`, on the addresses the connection then uses.
function guardedUrlRefusal (rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return 'not a URL';
  }
  if (url.protocol !== 'https:') return 'only https is fetched';
  if (url.username !== '' || url.password !== '') return 'credentials in the URL';
  const host = stripBrackets(url.hostname);
  if (isIP(host) !== 0 && isRefusedAddress(host)) return REFUSED_HOST;
  return null;
}

type LookupEntry = { address: string; family: number };
type Resolver = (hostname: string, options: { family?: number; hints?: number; all: true },
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupEntry[]) => void) => void;
let guardedResolver: Resolver = dnsLookupCallback as unknown as Resolver;

// Test-only: the name resolution of guarded fetches (null: the system's).
function _setGuardedResolverForTests (fn: Resolver | null): void {
  guardedResolver = fn ?? (dnsLookupCallback as unknown as Resolver);
}

// Largest catalogue a guarded fetch reads.
const GUARDED_MAX_BYTES = 32 * 1024 * 1024;

type GuardedFetchTestOptions = {
  /** Replaces the refused-address check (a local test server listens on a loopback address). */
  isRefused?: (address: string) => boolean;
  /** A certificate authority the test server's certificate is checked against. */
  ca?: string;
  maxBytes?: number;
};
let guardedTestOptions: GuardedFetchTestOptions = {};

// Test-only: what a guarded fetch to a local test server needs (null: the production behaviour).
function _setGuardedFetchForTests (opts: GuardedFetchTestOptions | null): void {
  guardedTestOptions = opts ?? {};
}

// The connection's own name resolution for a guarded fetch: resolves, then
// refuses the host when any of its addresses is private, loopback or
// link-local, before the socket connects. The check and the connection see
// the same addresses (no second resolution in between).
function guardedLookup (hostname: string, options: { family?: number; hints?: number; all?: boolean },
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupEntry[], family?: number) => void): void {
  const refused = guardedTestOptions.isRefused ?? isRefusedAddress;
  guardedResolver(hostname, { family: options?.family, hints: options?.hints, all: true }, (err, addresses) => {
    const list = err == null && Array.isArray(addresses) ? addresses : [];
    if (list.length === 0 || list.some((a) => refused(a.address))) return callback(new Error('refused: ' + REFUSED_NAME), '');
    if (options?.all === true) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

// GET of a guarded URL (already checked by `guardedUrlRefusal`): its own
// socket (no pooled connection made without the check), the pinned lookup,
// no redirect followed (a 3xx is a failure), the answer's status class only.
function guardedGetJson (rawUrl: string, userAgent: string, signal: AbortSignal): Promise<unknown> {
  const url = new URL(rawUrl);
  const maxBytes = guardedTestOptions.maxBytes ?? GUARDED_MAX_BYTES;
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      hostname: stripBrackets(url.hostname),
      port: url.port === '' ? undefined : Number(url.port),
      path: url.pathname + url.search,
      method: 'GET',
      headers: { 'User-Agent': userAgent, Accept: 'application/json' },
      lookup: guardedLookup,
      agent: false,
      signal,
      ...(guardedTestOptions.ca != null ? { ca: guardedTestOptions.ca } : {})
    }, (res: import('node:http').IncomingMessage) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        res.resume();
        return reject(new Error(`Event types fetch failed: HTTP ${Math.floor(status / 100)}xx`));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let tooLarge = false;
      res.on('data', (chunk: Buffer) => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > maxBytes) {
          // Rejected with this reason first: the destroy may also surface as an abort.
          tooLarge = true;
          const err = new Error('the answer is larger than ' + maxBytes + ' bytes');
          reject(err);
          req.destroy(err);
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (tooLarge) return;
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

type EventLike = { type: string; content?: unknown; [k: string]: unknown };
type JsonSchema = Record<string, unknown>;
type EventTypeInstance = {
  callValidator (v: TypeValidator, content: unknown): unknown;
};
type Validator = {
  validate (content: unknown, schema: JsonSchema, cb: (err: Error | null) => void): void;
  validateSchema (s: unknown): boolean;
  schemaShapeError (s: unknown): string | null;
  lastReport?: unknown;
};

type Catalogue = { types: Record<string, JsonSchema>; [section: string]: unknown };

// `types` is not a JSON Schema keyword, so neither the whole-catalogue
// `validateSchema` check nor a compile looks inside it: a type whose own schema
// is malformed loads silently, and its validator then fails to build, so every
// event of that type is refused. Two cheap signals make that visible without
// changing behaviour:
// - on load, each type schema is checked against the meta-schema (a few ms for
//   the whole list) and each malformed one is named in the log;
// - on use, a schema that still fails to compile (what the meta-schema cannot
//   see: an unresolvable `$ref`, an invalid regex) is named once.
// Wildcard entries such as `numset/*` are skipped: no event type ever matches them.
let bundledTypesChecked = false;
function warnAboutInvalidTypeSchemas (types: Record<string, JsonSchema> | null | undefined, source: string): void {
  if (types == null || typeof types !== 'object') return;
  const validator = jsonValidator() as Validator;
  const logger = getLogger('event-types');
  for (const [name, schema] of Object.entries(types)) {
    if (name.includes('*')) continue;
    const problem = validator.schemaShapeError(schema);
    if (problem != null) {
      logger.warn(`Event type "${name}" from ${source} has an invalid schema, so every event of this type will be refused: ${problem}`);
    }
  }
}
const typesReportedUncompilable = new Set<string>();
function warnOnceUncompilable (name: string, err: Error): void {
  if (typesReportedUncompilable.has(name)) return;
  typesReportedUncompilable.add(name);
  getLogger('event-types').warn(`Event type "${name}" has a schema that cannot be compiled, so every event of this type is refused: ${err.message}`);
}

function isCatalogue (value: unknown): boolean {
  const types = value != null && typeof value === 'object' ? (value as { types?: unknown }).types : null;
  return types != null && typeof types === 'object' && !Array.isArray(types);
}

// Applies a downloaded catalogue onto the current one, entry by entry: each
// entry of a section (a type, an extras, classes or sets entry) replaces the
// current one whole, and entries the download does not carry are kept. A deep
// merge would keep keys removed upstream inside a type, so a schema repaired
// upstream could stay broken on a running core. Keeping unpublished entries
// preserves the legacy types running cores accept.
function applyCatalogue (target: Catalogue, source: Record<string, unknown>): Catalogue {
  const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  for (const [section, value] of Object.entries(source)) {
    const current = target[section];
    if (isPlainObject(value) && isPlainObject(current)) {
      for (const [key, entry] of Object.entries(value)) current[key] = entry;
    } else {
      target[section] = value;
    }
  }
  return target;
}

// Returns true if the name given refers to a series type. Currently this means
// that the name starts with SERIES_PREFIX.
//
function isSeriesType (name: string): boolean {
  return name.startsWith(SERIES_PREFIX);
}
// A validator that can check values against a types JSON Schema.
//

class TypeValidator {
  // Validates the given event type against its schema.
  //
  validate (type: EventTypeInstance, content: unknown) {
    return type.callValidator(this, content);
  }

  async validateWithSchema (content: unknown, schema: JsonSchema) {
    const validator = jsonValidator() as Validator;
    await new Promise<void>((resolve, reject) => {
      validator.validate(content, schema, (err: Error | null) => err ? reject(err) : resolve());
    });
    return content;
  }
}
// A repository of types that Pryv knows about. It is seeded from
// 'types/event-types.default.json' in this component; once the server is
// running, a catalogue loaded from the configured event types sources
// (`tryUpdateFrom`) is applied onto it.
//
// There are several different kind of types:
//
//  * 'leaf' types, which form the types you would use in vanilla events, such
//    as 'mass/kg' or 'picture/attached'.
//  * 'series' types, which describe a sequence of individual data points, each
//    data point being of the same leaf type.
//
// Leaf types are further divided into 'complex' types and 'basic' types.
// Complex types are objects with attributes, each attribute being itself either
// of a complex or a basic type. E.g. 'message/email'.
//
// Basic types hold a single value of a value type ('number', 'string', ...),
// e.g. 'mass/kg'.
//
// Synopsis:
//
//    const repo = new TypeRepository();
//    await repo.tryUpdateFrom(sources, apiVersion);
//
//    const type = repo.lookup('mass/kg');
//    const seriesType = repo.lookup('series:mass/kg');
//

class TypeRepository {
  _validator: Validator;
  constructor () {
    this._validator = jsonValidator() as Validator;
    if (!bundledTypesChecked) {
      bundledTypesChecked = true;
      warnAboutInvalidTypeSchemas(defaultTypes.types, 'the bundled default event types');
    }
  }

  /**
   * Validates the content of an event against the schema of its type and
   * resolves to that content (null when absent). Rejects with the validator's
   * error list on content that does not match, and with an Error when the
   * schema cannot be compiled or the type is not in the dictionary.
   *
   * The light path for event content: the api-server uses `isSeriesType()`,
   * `isKnown()` and this method; `lookup()` then `validator()` is the heavier
   * one.
   */
  async validate (event: EventLike) {
    const content = event.content != null ? event.content : null;
    const schema = defaultTypes.types[event.type] as JsonSchema | undefined;
    if (schema == null) { throw new Error(`Event type validation was used on the unknown type "${event.type}".`); }
    return fromCallback((cb: (err: Error | null) => void) => this._validator.validate(content, schema, cb))
      .then(() => content, (err: unknown) => {
        // Content that does not match rejects with the validator's error list;
        // an Error means the schema itself could not be compiled.
        if (err instanceof Error) warnOnceUncompilable(event.type, err);
        throw err;
      });
  }

  // Returns true if the type given by `name` is known by Pryv: part of the
  // bundled types list or of a catalogue applied since (#tryUpdate). A series
  // type is known when its leaf type is.
  //
  isKnown (name: string): boolean {
    if (isSeriesType(name)) {
      const leafTypeName = name.slice(SERIES_PREFIX.length);
      return this.isKnown(leafTypeName);
    }
    return defaultTypes.types[name] != null;
  }

  // Lookup a leaf type by name. A leaf type is either simple ('mass/kg') or
  // complex ('position/wgs84'). Leaf types are listed in
  // `event-types.default.json`.
  //
  lookupLeafType (name: string) {
    if (!this.isKnown(name)) { throw new errors.TypeDoesNotExistError(`Type '${name}' does not exist in this Pryv instance.`); }
    const typeSchema = defaultTypes.types[name];
    if (typeSchema.type === 'object') {
      return new ComplexType(name, typeSchema);
    }
    return new BasicType(name, typeSchema);
  }

  // Lookup a Pryv Event Type by name. To check if a type exists, use
  // `#isKnown`. Pryv types are either leaf types ('mass/kg', 'position/wgs84')
  // or series types ('series:LEAFTYPE').
  //
  // @throw {TypeDoesNotExistError} when name doesn't refer to a known type.
  //
  lookup (name: string) {
    if (isSeriesType(name)) {
      const leafTypeName = name.slice(SERIES_PREFIX.length);
      const leafType = this.lookupLeafType(leafTypeName);
      return new SeriesRowType(leafType);
    }
    // assert: Not a series type, must be a leaf type.
    return this.lookupLeafType(name);
  }

  // Produces a validator instance.
  //
  validator () {
    return new TypeValidator();
  }

  // Tries to update the stored type definitions with the catalogue at
  // `sourceURL` (https, or a `file://` path for tests), applied onto the
  // current one (see `applyCatalogue`). Throws when it cannot be loaded or is
  // not a valid catalogue; the load state records the outcome.
  //
  // `options.guarded` (a URL from the platform store that is not the core's
  // local value): https only, no credentials, no host resolving to a private,
  // loopback or link-local address (no exception: a catalogue on a private
  // network is set in the core's own configuration), checked on the addresses
  // the connection uses, and no redirect followed.
  async tryUpdate (sourceURL: string, apiVersion?: string, options: { guarded?: boolean } = {}) {
    function unavailableError (err: unknown): never {
      const e = new Error('Could not update event types from ' +
                sourceURL +
                '\nError: ' +
                (err as Error).message);
      loadState.lastError = e.message;
      throw e;
    }
    function invalidError (err: unknown): never {
      const e = new Error('Invalid event types schema returned from ' +
                sourceURL +
                '\nErrors: ' +
                (err as { errors?: unknown })?.errors);
      loadState.lastError = e.message;
      throw e;
    }
    const FILE_PROTOCOL = 'file://';
    function isFileUrl (url: string) {
      return url.startsWith(FILE_PROTOCOL);
    }
    function removeFileProtocol (url: string) {
      return url.substring(FILE_PROTOCOL.length);
    }
    loadState.lastAttemptAt = Date.now();
    let eventTypesDefinition: Record<string, unknown> | undefined;
    try {
      if (options.guarded === true) {
        const refusal = guardedUrlRefusal(sourceURL);
        if (refusal != null) throw new Error('refused: ' + refusal);
      }
      if (isFileUrl(sourceURL)) {
        // used for tests
        let filePath = removeFileProtocol(sourceURL);
        if (!path.isAbsolute(filePath) && !fs.existsSync(filePath)) {
          // Relative file URLs are repo-root-relative (like the
          // service-info URL they usually come from); component test
          // runners set cwd to the component dir, so fall back to the
          // repo root when the cwd-relative path does not exist.
          const rootPath = path.join(REPO_ROOT, filePath);
          if (fs.existsSync(rootPath)) filePath = rootPath;
        }
        eventTypesDefinition = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      } else {
        const USER_AGENT_PREFIX = 'Pryv.io/';
        // Bound the WHOLE exchange, headers AND body: awaiting this at boot must
        // not hang forever on a server that returns 200 then stalls the body.
        // The body read stays inside the timed region so the abort aborts it too
        // (undici aborts an in-flight body read when the signal fires).
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
          if (options.guarded === true) {
            eventTypesDefinition = await guardedGetJson(sourceURL, USER_AGENT_PREFIX + apiVersion, controller.signal) as Record<string, unknown>;
          } else {
            const res = await fetch(sourceURL, {
              headers: { 'User-Agent': USER_AGENT_PREFIX + apiVersion },
              signal: controller.signal,
              redirect: 'follow'
            });
            if (!res.ok) {
              // The status class only: the state is shown to administrators, the
              // upstream's own words are not.
              throw new Error(`Event types fetch failed: HTTP ${Math.floor(res.status / 100)}xx`);
            }
            eventTypesDefinition = await res.json();
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (err) {
      unavailableError(err);
    }
    // Any JSON object is a valid JSON Schema, an error page included: without a
    // `types` list it is no catalogue, and must not count as a loaded one.
    if (!isCatalogue(eventTypesDefinition)) {
      return unavailableError(new Error('the answer is not an event types list (no "types" object)'));
    }
    const validator = this._validator;
    if (!validator.validateSchema(eventTypesDefinition)) { return invalidError(validator.lastReport); }
    // Apply the downloaded list onto the current one, then check what will
    // actually be used.
    defaultTypes = applyCatalogue(defaultTypes, eventTypesDefinition!);
    warnAboutInvalidTypeSchemas(defaultTypes.types, `the event types loaded from ${sourceURL}`);
    // Record success: a trusted dictionary is now in effect, so the API may
    // stop failing closed on unknown types.
    loadState.everSucceeded = true;
    loadState.degraded = false;
    loadState.source = sourceURL;
    loadState.version = (eventTypesDefinition!.version as string | null | undefined) ?? loadState.version;
    loadState.lastSuccessAt = Date.now();
    loadState.lastError = null;
  }

  // Tries the sources in order (see `eventTypesSources` in
  // platformConfig): the first that loads wins and its URL is answered; a
  // failing source with another one after it is reported to `onFallback`.
  // Throws the last failure when none loads.
  async tryUpdateFrom (sources: ReadonlyArray<{ url: string; guarded: boolean }>, apiVersion?: string,
    onFallback?: (failed: string, next: string, err: Error) => void): Promise<string> {
    let lastErr: unknown = new Error('no event types source');
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i];
      try {
        await this.tryUpdate(source.url, apiVersion, { guarded: source.guarded });
        return source.url;
      } catch (err) {
        lastErr = err;
        if (i + 1 < sources.length && onFallback != null) onFallback(source.url, sources[i + 1].url, err as Error);
      }
    }
    throw lastErr;
  }

  // True until a dictionary fetch has ever succeeded. While degraded, the
  // published type set has never loaded, so unknown types cannot be validated
  // and the API must refuse them rather than accept them unvalidated.
  isDegraded (): boolean {
    return !loadState.everSucceeded;
  }

  // Copy of the current dictionary load state, for operator observability.
  getLoadState (): EventTypesLoadState {
    return getEventTypesLoadState();
  }
}
export { TypeRepository, SeriesRowType, isSeriesType, errors, getEventTypesLoadState, _resetEventTypesLoadStateForTests, _setGuardedResolverForTests, _setGuardedFetchForTests, guardedLookup, guardedGetJson };
