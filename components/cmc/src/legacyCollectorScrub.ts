/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import {
  hasClearCredential, takeUrlUserinfo, MAX_DEPTH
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
 *   - the user part of every URL in any string of the content, whatever its
 *     field and its depth (to MAX_DEPTH): `apiEndpoint`, but also `accessInfo`
 *     (a whole `access-info` answer whose `clientData` used to come with
 *     endpoints, tokens included), `deactivatedDetail` and any other field;
 *   - in `request/collector-client-v1`, `accessInfo.token`, which that method
 *     has always answered;
 *   - then every occurrence, in any string of the content, of each token so
 *     found that is at least MIN_TOKEN_LENGTH characters long (a shorter one
 *     could match ordinary text): it is cut out of the string, and a property
 *     whose whole value is such a token is removed, as `accessInfo.token` is.
 *     A token in a query (`?auth=<token>`), a copy under another key, a token
 *     quoted in a message: all go.
 *
 * A token that appears only bare (never in a URL user part nor as
 * `accessInfo.token` of the same row) cannot be told from any other text: it
 * stays. A token used as a property NAME stays too. `leftoverFields` names the
 * fields that still hold a credential, for the operator.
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
 * Shorter than this, a token found is not looked for elsewhere in the content
 * (it could be part of ordinary text), nor reported as left over.
 */
const MIN_TOKEN_LENGTH = 8;

/**
 * A token found in a record (never printed), the field holding it (a field
 * of the three shapes, else `other`; `accessInfo.token`), the URL that says
 * where it belongs (without the token; null when it cannot be told) and, when
 * the URL is the record's endpoint (`isEndpoint`), the username and the access
 * id the record gives for it. `bare`: a token already found elsewhere in the
 * same content, removed here where it appeared as plain text.
 */
type FoundCredential = { token: string; endpoint: string | null; field: string; isEndpoint: boolean; username?: string; accessId?: string; bare?: boolean };

/**
 * `cleaned`: the content without its tokens, null when there is nothing to
 * remove. `found`: the tokens removed, one per place. `changed`: the strings
 * that differ or are gone, counted on the result, independently of the
 * removal. `explained`: the strings the removal changed because of a URL user
 * part or a token it found. When some changed string is not explained
 * (`accountedFor` is false), the row must be left.
 */
type Taken = { cleaned: Bag | null; found: FoundCredential[]; changed: number; explained?: number };

/** Whether the tokens found account for every string the removal changes. */
function accountedFor (taken: Pick<Taken, 'found' | 'changed' | 'explained'>): boolean {
  if (taken.changed === 0) return taken.found.length === 0;
  return taken.found.length > 0 && (taken.explained ?? taken.found.length) >= taken.changed;
}

function isBag (value: unknown): value is Bag {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** The name a report gives to a top-level field. */
function fieldName (key: string): string {
  return KNOWN_FIELDS.has(key) ? key : 'other';
}

/**
 * The content without its tokens, and the tokens, in one pass: what is
 * reported and what is removed come from the same finder. A new object; the
 * input is not mutated.
 */
function takeLegacyCollector (type: unknown, content: Content): Taken {
  const none: Taken = { cleaned: null, found: [], changed: 0, explained: 0 };
  if (typeof type !== 'string' || !LEGACY_COLLECTOR_TYPES.includes(type) || !isBag(content)) return none;
  const said = saidOfEndpoint(type, content);
  const infoToken = type === REQUEST && holdsToken(content.accessInfo) ? content.accessInfo.token : null;
  let endpoint = typeof content.apiEndpoint === 'string' ? takeUrlUserinfo(content.apiEndpoint).value : null;
  if (endpoint != null && infoToken != null && infoToken.length >= MIN_TOKEN_LENGTH) endpoint = endpoint.split(infoToken).join('');
  const extra: FoundCredential[] = infoToken == null
    ? []
    : [{ token: infoToken, endpoint, field: 'accessInfo.token', isEndpoint: true, ...said }];
  const taken = takeEverywhere(content, [], (key, text, whole) => {
    const isEndpoint = whole && key === 'apiEndpoint' && text === content.apiEndpoint;
    return { isEndpoint, ...(isEndpoint ? said : {}) };
  }, extra);
  if (infoToken != null) {
    // A short token (not removed as a value above) goes all the same: that is what the field holds.
    const accessInfo = taken.value.accessInfo;
    if (isBag(accessInfo) && Object.hasOwn(accessInfo, 'token')) {
      const without = { ...accessInfo };
      delete without.token;
      taken.value.accessInfo = without;
      taken.explained++;
    }
  }
  const changed = changedStrings(content, taken.value);
  return { cleaned: changed === 0 ? null : taken.value, found: taken.found, changed, explained: taken.explained };
}

/** Marks a property to remove (its whole value was a token). */
const DROP = Symbol('drop');

/**
 * `value` (an object) without the URL user parts of any string in it and
 * without any occurrence of the tokens: those found in its URL user parts,
 * those of `extra` (found by the caller) and `known` (found elsewhere, not
 * reported again here), the ones at least MIN_TOKEN_LENGTH long. Every place a
 * token is removed is in `found`, attributed to the top-level key holding it.
 * `explained`: the strings changed (or removed) for one of these reasons.
 * @param describe what a URL user part found in top-level `key` says of its endpoint
 */
function takeEverywhere (
  value: Bag,
  known: readonly string[],
  describe: (key: string, text: string, whole: boolean) => { isEndpoint: boolean; username?: string; accessId?: string },
  extra: FoundCredential[] = []
): { value: Bag; found: FoundCredential[]; explained: number } {
  const found: FoundCredential[] = [];
  // 1. The tokens: every URL user part, at any depth.
  for (const [key, item] of Object.entries(value)) {
    eachString(item, (text) => {
      for (const { userinfo, url, whole } of takeUrlUserinfo(text).taken) {
        found.push({ token: tokenOf(userinfo), endpoint: url, field: fieldName(key), ...describe(key, text, whole) });
      }
    });
  }
  found.push(...extra);
  const own = new Set(found.map((c) => c.token));
  const tokens = [...new Set([...own, ...known])].filter((t) => t.length >= MIN_TOKEN_LENGTH)
    .sort((a, b) => b.length - a.length); // a token inside another one goes with it
  // 2. The removal, on each string.
  let explained = 0;
  const out: Bag = {};
  for (const [key, item] of Object.entries(value)) {
    const clean = (text: string): string | typeof DROP => {
      if (tokens.includes(text)) {
        explained++;
        bare(key, text);
        return DROP;
      }
      let next = takeUrlUserinfo(text).value;
      const userinfo = next !== text;
      let removed = false;
      for (const token of tokens) {
        if (!next.includes(token)) continue;
        next = next.split(token).join('');
        removed = true;
        bare(key, token);
      }
      if (userinfo || removed) explained++;
      return next;
    };
    const cleaned = cleanStrings(item, clean, 0);
    if (cleaned !== DROP) out[key] = cleaned;
  }
  /** A place where a token of this value was removed as text: one entry per token and field. */
  function bare (key: string, token: string): void {
    if (!own.has(token)) return; // found by the caller elsewhere: reported there
    const field = fieldName(key);
    if (found.some((c) => c.token === token && (c.field === field || (c.field === 'accessInfo.token' && field === 'accessInfo')))) return;
    found.push({ token, endpoint: null, field, isEndpoint: false, bare: true });
  }
  return { value: out, found, explained };
}

/** A deep copy of `value` with each string replaced by `clean(string)`; DROP removes a property (an array keeps the place, empty). */
function cleanStrings (value: unknown, clean: (s: string) => string | typeof DROP, depth: number): unknown {
  if (typeof value === 'string') return clean(value);
  if (value == null || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    return value.map((v) => {
      const c = cleanStrings(v, clean, depth + 1);
      return c === DROP ? '' : c;
    });
  }
  // `Object.fromEntries` keeps an own key named `__proto__` as data.
  return Object.fromEntries(Object.entries(value as Bag)
    .map(([k, v]) => [k, cleanStrings(v, clean, depth + 1)] as const)
    .filter(([, v]) => v !== DROP));
}

/** What a request record says of the access its endpoint names. */
function saidOfEndpoint (type: string, content: Bag): { username?: string; accessId?: string } {
  const info = type === REQUEST && isBag(content.accessInfo) ? content.accessInfo : null;
  const user = info?.user;
  return {
    ...(isBag(user) && typeof user.username === 'string' ? { username: user.username } : {}),
    ...(typeof info?.id === 'string' ? { accessId: info.id } : {}),
  };
}

/**
 * A Pryv endpoint carries its token as the URL's username, alone. With a
 * username and a password (no shape the server ever made) both are removed,
 * and only the username is looked up.
 */
function tokenOf (userinfo: string): string {
  const i = userinfo.indexOf(':');
  if (i < 0) return userinfo;
  return i === 0 ? userinfo.slice(1) : userinfo.slice(0, i);
}

/** The strings of `before` that are not the same, or not there, in `after`. */
function changedStrings (before: unknown, after: unknown, depth: number = 0): number {
  if (typeof before === 'string') return before === after ? 0 : 1;
  if (before == null || typeof before !== 'object' || depth >= MAX_DEPTH) return 0;
  const other = (after != null && typeof after === 'object' ? after : {}) as Bag;
  let n = 0;
  for (const [key, value] of Object.entries(before)) n += changedStrings(value, Object.hasOwn(other, key) ? other[key] : undefined, depth + 1);
  return n;
}

/** The content without its tokens, or `null` when there is nothing to remove. */
function scrubLegacyCollector (type: unknown, content: Content): Bag | null {
  return takeLegacyCollector(type, content).cleaned;
}

/** The tokens `scrubLegacyCollector` removes from this content. */
function legacyCollectorCredentials (type: unknown, content: Content): FoundCredential[] {
  return takeLegacyCollector(type, content).found;
}

/** Whether an `access-info` answer still holds the access's token. */
function holdsToken (accessInfo: unknown): accessInfo is Bag & { token: string } {
  return isBag(accessInfo) && typeof accessInfo.token === 'string' && accessInfo.token !== '';
}

/** Calls `visit` on every string in `value`. */
function eachString (value: unknown, visit: (s: string) => void, depth: number = 0): void {
  if (typeof value === 'string') return visit(value);
  if (value == null || typeof value !== 'object' || depth >= MAX_DEPTH) return;
  for (const item of Object.values(value)) eachString(item, visit, depth + 1);
}

/**
 * Whether `apiEndpoint` (with any token removed) is something this module
 * does not understand, so that a token may remain in it: not a string, not an
 * http(s) URL, a URL that kept its user part (one with white space in it), or
 * a URL with a non-empty `auth` query parameter (one the rewrite emptied
 * held a token it found). Absent: false.
 */
function endpointNotUnderstood (content: Content): boolean {
  if (!isBag(content) || content.apiEndpoint == null || content.apiEndpoint === '') return false;
  if (typeof content.apiEndpoint !== 'string') return true;
  try {
    const url = new URL(content.apiEndpoint);
    return (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '' ||
      (url.searchParams.get('auth') ?? '') !== '';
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
  const known = tokens.filter((t) => t.length >= MIN_TOKEN_LENGTH);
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
 * Whether there is one, and whether one holds a token that
 * `takeClientDataCopies` removes.
 */
function collectorRecordInClientData (clientData: unknown): { present: boolean; holdsCredential: boolean } {
  const { present, cleaned } = takeClientDataCopies(clientData);
  return { present, holdsCredential: cleaned != null };
}

/**
 * The `clientData` of an access without the tokens of the copies of a
 * `request/collector-client-v1` event it holds (see
 * `collectorRecordInClientData`): the `eventData.content` of each copy as a
 * record is (`takeLegacyCollector`), then the copy as a whole as any record
 * content is (every URL user part, every occurrence of a token found in the
 * copy or in `known`: the tokens found in the account's records). Nothing
 * outside the copies changes. `cleaned` is null when there is nothing to
 * remove; `found`: the tokens found in the copies (those of `known` that only
 * appear bare are removed, not listed); `changed` / `explained` as for a record.
 */
function takeClientDataCopies (clientData: unknown, known: readonly string[] = []): { present: boolean; cleaned: unknown; found: FoundCredential[]; changed: number; explained: number } {
  const found: FoundCredential[] = [];
  let present = false;
  let explained = 0;
  const walk = (value: unknown, depth: number): unknown => {
    if (value == null || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
    if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
    const bag = value as Bag;
    if (isBag(bag.eventData) && bag.eventData.type === REQUEST) {
      present = true;
      const content = takeLegacyCollector(REQUEST, bag.eventData.content);
      found.push(...content.found);
      explained += content.explained ?? 0;
      const copy: Bag = content.cleaned == null ? bag : { ...bag, eventData: { ...bag.eventData, content: content.cleaned } };
      const whole = takeEverywhere(copy, known, () => ({ isEndpoint: false }), content.found);
      // The content's own entries were given as `extra`: only the new places are added.
      found.push(...whole.found.filter((c) => !content.found.includes(c)));
      explained += whole.explained;
      return whole.value;
    }
    return Object.fromEntries(Object.entries(bag).map(([k, v]) => [k, walk(v, depth + 1)]));
  };
  const next = walk(clientData, 0);
  const changed = changedStrings(clientData, next);
  return { present, cleaned: changed === 0 ? null : next, found, changed, explained };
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

/** The host an endpoint names and, best guess, its account: the first path segment, else the first host label. */
function endpointAccount (endpoint: string | null): { host: string | null, account: string | null } {
  const host = hostOf(endpoint);
  if (endpoint == null || host == null) return { host: null, account: null };
  const url = new URL(endpoint);
  const segment = url.pathname.split('/')[1] ?? '';
  return { host, account: (segment !== '' ? segment : url.hostname.split('.')[0]).toLowerCase() };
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
  takeLegacyCollector,
  accountedFor,
  scrubLegacyCollector,
  legacyCollectorCredentials,
  endpointNotUnderstood,
  leftoverFields,
  legacyCollectorState,
  collectorRecordInClientData,
  takeClientDataCopies,
  MIN_TOKEN_LENGTH,
  endpointUsernames,
  isOwnEndpoint,
  endpointAccount,
};
export type { FoundCredential, EndpointConfig, Taken };
