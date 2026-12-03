/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import {
  hasClearCredential, sealStrings, withoutUrlUserinfo, MAX_DEPTH
} from 'storages/interfaces/_shared/credentialStrings.ts';

/**
 * Token removal from legacy collector records.
 *
 * Before the consent plugin, a client library kept its invitations in plain
 * events, each holding an API endpoint with its token:
 *
 *   - `response/collector-v1`, requester's account, streams `<collector>-inbox`
 *     then `<collector>-archive`: `{ type, eventId, apiEndpoint?, chat?, system? }`
 *   - `invite/collector-v1`, requester's account, streams `<collector>-pending`,
 *     `-active` or `-error`:
 *     `{ name, customData, sourceEventId?, apiEndpoint?, chat?, system?, errorType? }`
 *   - `request/collector-client-v1`, the other party's account:
 *     `{ apiEndpoint, requesterEventId, requesterEventData, accessInfo, status, deactivatedDetail? }`
 *
 * What is removed, and nothing else:
 *   - the user part of the URL(s) in `apiEndpoint` (all three types);
 *   - in `request/collector-client-v1`, from `accessInfo` (a whole
 *     `access-info` answer): its `token`, which that method has always
 *     answered, and the user part of any URL in it (its `clientData` used to
 *     come with the endpoints stored there, tokens included);
 *   - in `request/collector-client-v1`, the user part of any URL in
 *     `deactivatedDetail`.
 *
 * Any other field is left as it is; `leftoverFields` names those that still
 * hold a credential, for the operator.
 *
 * Used by `bin/cmc-scrub-credentials.js --legacy-collector` only: the running
 * core knows nothing of these records.
 */

type Content = unknown;
type Bag = Record<string, unknown>;

const RESPONSE = 'response/collector-v1';
const INVITE = 'invite/collector-v1';
const REQUEST = 'request/collector-client-v1';

const LEGACY_COLLECTOR_TYPES: readonly string[] = Object.freeze([RESPONSE, INVITE, REQUEST]);

/** The stream id suffixes that tell the state of a record, per type. */
const STATE_SUFFIXES: Record<string, readonly string[]> = {
  [RESPONSE]: ['inbox', 'archive'],
  [INVITE]: ['pending', 'active', 'error'],
};

/** Fields of the three shapes, the only ones named in a report (any other is `other`). */
const KNOWN_FIELDS = new Set([
  'type', 'eventId', 'chat', 'system', 'name', 'customData', 'sourceEventId', 'errorType',
  'requesterEventId', 'requesterEventData', 'status', 'apiEndpoint', 'accessInfo', 'deactivatedDetail',
]);

/** A short word, never a token (no digit, 20 characters at most). */
const STATUS_WORD = /^[A-Za-z][A-Za-z-]{0,19}$/;

/**
 * A token found in a record, the URL that carried it (null when it came as a
 * plain value) and the username the record gives for it. Never printed.
 */
type FoundCredential = { token: string; endpoint: string | null; username?: string };

function isBag (value: unknown): value is Bag {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** The fields of a record of `type` whose URLs are rewritten. */
function urlFields (type: string): string[] {
  return type === REQUEST ? ['apiEndpoint', 'accessInfo', 'deactivatedDetail'] : ['apiEndpoint'];
}

/** `value` with the user part of every URL in it removed (nothing else changes, at any depth it reaches). */
function withoutUrlCredentials (value: unknown): unknown {
  return sealStrings(value, withoutUrlUserinfo);
}

/**
 * The content without its tokens, or `null` when there is nothing to remove.
 * A new object; the input is not mutated.
 */
function scrubLegacyCollector (type: unknown, content: Content): Bag | null {
  if (typeof type !== 'string' || !LEGACY_COLLECTOR_TYPES.includes(type) || !isBag(content)) return null;
  let cleaned: Bag | null = null;
  const set = (key: string, value: unknown): void => { cleaned = { ...(cleaned ?? content), [key]: value }; };
  for (const key of urlFields(type)) {
    if (Object.hasOwn(content, key) && hasClearCredential(content[key])) set(key, withoutUrlCredentials(content[key]));
  }
  if (type === REQUEST && holdsToken(content.accessInfo)) {
    const accessInfo = { ...((cleaned ?? content) as Bag).accessInfo as Bag };
    delete accessInfo.token;
    set('accessInfo', accessInfo);
  }
  return cleaned;
}

/** Whether an `access-info` answer still holds the access's token. */
function holdsToken (accessInfo: unknown): accessInfo is Bag & { token: string } {
  return isBag(accessInfo) && typeof accessInfo.token === 'string' && accessInfo.token !== '';
}

/** The tokens `scrubLegacyCollector` would remove from this content. */
function legacyCollectorCredentials (type: unknown, content: Content): FoundCredential[] {
  if (typeof type !== 'string' || !LEGACY_COLLECTOR_TYPES.includes(type) || !isBag(content)) return [];
  const found: FoundCredential[] = [];
  for (const key of urlFields(type)) eachString(content[key], (s) => { found.push(...credentialsInString(s)); });
  if (type === REQUEST && holdsToken(content.accessInfo)) {
    const user = content.accessInfo.user;
    const username = isBag(user) && typeof user.username === 'string' ? user.username : undefined;
    found.push({
      token: content.accessInfo.token,
      endpoint: typeof content.apiEndpoint === 'string' ? content.apiEndpoint : null,
      ...(username != null ? { username } : {}),
    });
  }
  return found;
}

/** Calls `visit` on every string in `value`. */
function eachString (value: unknown, visit: (s: string) => void, depth: number = 0): void {
  if (typeof value === 'string') return visit(value);
  if (value == null || typeof value !== 'object' || depth >= MAX_DEPTH) return;
  for (const item of Object.values(value)) eachString(item, visit, depth + 1);
}

/** The credentials of the URLs in a string (the URL itself, or URLs in a text, percent-encoded or not). */
function credentialsInString (text: string): FoundCredential[] {
  const whole = /\s/.test(text) ? null : credentialOfUrl(text);
  if (whole != null) return [whole];
  const texts = [text];
  if (/%40/i.test(text)) {
    try { texts.push(decodeURIComponent(text)); } catch { /* not percent-encoded as a whole */ }
  }
  for (const t of texts) {
    const found = (t.match(/[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/?#@"'<>]{1,512}@[^\s"'<>]{1,512}/gi) ?? [])
      .map(credentialOfUrl).filter((c): c is FoundCredential => c != null);
    if (found.length > 0) return found;
  }
  return [];
}

function credentialOfUrl (text: string): FoundCredential | null {
  try {
    const url = new URL(text);
    const raw = url.username !== '' ? url.username : url.password;
    if (raw === '') return null;
    let token = raw;
    try { token = decodeURIComponent(raw); } catch { /* as it is */ }
    return { token, endpoint: text };
  } catch {
    return null;
  }
}

/**
 * Whether `apiEndpoint` (with any token removed) is something this module
 * does not understand, so that a token may remain in it: not a string, not an
 * http(s) URL, or a URL with an `auth` query parameter. Absent: false.
 */
function endpointNotUnderstood (content: Content): boolean {
  if (!isBag(content) || content.apiEndpoint == null || content.apiEndpoint === '') return false;
  if (typeof content.apiEndpoint !== 'string') return true;
  try {
    const url = new URL(content.apiEndpoint);
    return (url.protocol !== 'https:' && url.protocol !== 'http:') || url.searchParams.has('auth');
  } catch {
    return true;
  }
}

/**
 * The fields of the scrubbed content that still hold a credential: a URL with
 * a user part, or one of the `tokens` that were removed. Unknown field names
 * are all reported as `other`.
 */
function leftoverFields (cleaned: Content, tokens: string[] = []): string[] {
  if (!isBag(cleaned)) return [];
  const known = tokens.filter((t) => t.length >= 8);
  const out = new Set<string>();
  for (const [key, value] of Object.entries(cleaned)) {
    let dirty = hasClearCredential(value);
    if (!dirty && known.length > 0) eachString(value, (s) => { if (known.some((t) => s.includes(t))) dirty = true; });
    if (dirty) out.add(KNOWN_FIELDS.has(key) ? key : 'other');
  }
  return [...out].sort();
}

/**
 * The state of a record: the suffix of its stream for responses and invites,
 * `content.status` for requests; `other` when it is neither known nor a word.
 */
function legacyCollectorState (type: string, streamIds: unknown, content: Content): string {
  if (type === REQUEST) {
    const status = isBag(content) ? content.status : undefined;
    if (status == null) return 'no status';
    return typeof status === 'string' && STATUS_WORD.test(status) ? status : 'other';
  }
  const ids = Array.isArray(streamIds) ? streamIds : [];
  for (const suffix of STATE_SUFFIXES[type] ?? []) {
    if (ids.some((id) => typeof id === 'string' && id.endsWith('-' + suffix))) return suffix;
  }
  return 'other';
}

/**
 * Copies of a `request/collector-client-v1` event inside an access's
 * `clientData`: an object with `eventData.type` of that type, under any key.
 * Reports only whether there is one, and whether one holds a token.
 */
function collectorRecordInClientData (clientData: unknown): { present: boolean; holdsCredential: boolean } {
  const out = { present: false, holdsCredential: false };
  const walk = (value: unknown, depth: number): void => {
    if (value == null || typeof value !== 'object' || depth >= MAX_DEPTH) return;
    if (isBag(value) && isBag(value.eventData) && value.eventData.type === REQUEST) {
      out.present = true;
      if (scrubLegacyCollector(REQUEST, value.eventData.content) != null) out.holdsCredential = true;
    }
    for (const item of Object.values(value)) walk(item, depth + 1);
  };
  walk(clientData, 0);
  return out;
}

/**
 * The names an endpoint may give to its account: the first path segment
 * (`https://<host>/<username>/`) and the first host label
 * (`https://<username>.<domain>/`), lower case.
 */
function endpointUsernames (endpoint: string | null): string[] {
  if (endpoint == null) return [];
  try {
    const url = new URL(endpoint);
    const names = [url.pathname.split('/')[1], url.hostname.split('.')[0]];
    return [...new Set(names.filter((n): n is string => n != null && n !== '').map((n) => n.toLowerCase()))];
  } catch {
    return [];
  }
}

/** The configuration values that tell how this platform addresses its accounts. */
type EndpointConfig = { api?: unknown; publicUrl?: unknown; coreUrl?: unknown; domain?: unknown };

/**
 * Whether `endpoint` is one of this platform's, for the account `name`: its
 * host is the one of `service.api` for that name, of `dnsLess.publicUrl` or
 * `core.url`, or `<name>.<dns.domain>`.
 */
function isOwnEndpoint (endpoint: string | null, name: string, config: EndpointConfig): boolean {
  const host = hostOf(endpoint);
  if (host == null) return false;
  const own = [
    typeof config.api === 'string' ? config.api.replace('{username}', name) : null,
    config.publicUrl,
    config.coreUrl,
    typeof config.domain === 'string' && config.domain !== '' ? 'https://' + name + '.' + config.domain + '/' : null,
  ];
  return own.some((url) => hostOf(url) === host);
}

function hostOf (url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

export {
  LEGACY_COLLECTOR_TYPES,
  scrubLegacyCollector,
  legacyCollectorCredentials,
  endpointNotUnderstood,
  leftoverFields,
  legacyCollectorState,
  collectorRecordInClientData,
  endpointUsernames,
  isOwnEndpoint,
};
export type { FoundCredential };
