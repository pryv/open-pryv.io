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
 *     found that has a Pryv token's shape: the user part of an http(s) URL
 *     without a password, or `accessInfo.token`; at least MIN_TOKEN_LENGTH
 *     characters long (a shorter one could match ordinary text); neither equal
 *     to nor part of an identity value of the row (an id, a username, a host,
 *     a host label or the first path segment of a URL: cutting it would damage
 *     that value). It is cut out of the string, and a property whose whole
 *     value is such a token is removed, as `accessInfo.token` is. A token in a
 *     query (`?auth=<token>`), a copy under another key, a token quoted in a
 *     message: all go.
 *   - An occurrence inside a longer run of letters and digits is never cut:
 *     the row is refused (left as it is, reported).
 *
 * A token that appears only bare (never in a URL user part nor as
 * `accessInfo.token` of the same row) cannot be told from any other text: it
 * stays. A token used as a property NAME stays too; so does a token that is
 * part of an identity value of the row (reported as NOT CLEANED, for a check
 * by hand), and the user part of a URL written with escaped slashes (`\/`).
 * `leftoverFields` names the fields that still hold a credential.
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
 * same content, removed here where it appeared as plain text. `spreads: false`:
 * a user part that is not looked for elsewhere (not of an http(s) URL, or with
 * a password): removed from its URL only.
 */
type FoundCredential = { token: string; endpoint: string | null; field: string; isEndpoint: boolean; username?: string; accessId?: string; bare?: boolean; spreads?: false };

/**
 * `cleaned`: the content without its tokens, null when there is nothing to
 * remove. `found`: the tokens removed, one per place. `changed`: the strings
 * that differ or are gone, counted on the result, independently of the
 * removal. `explained`: the strings the removal changed because of a URL user
 * part or a token it removed. `undelimited`: the occurrences of a token found
 * that sit inside a longer run of letters and digits (not cut: the token may
 * be part of another value). `known`: the cuts of a token of the caller's
 * `known` list, one per string and token (not listed in `found`). `cut`: the strings where
 * a token was cut out as text (or a property removed). When some changed
 * string is not explained, or an occurrence is not delimited (`accountedFor`
 * is false), the row must be left.
 */
type Taken = { cleaned: Bag | null; found: FoundCredential[]; changed: number; explained?: number; undelimited?: number; known?: number; cut?: number };

/** Whether the tokens found account for every string the removal changes, each cut delimited. */
function accountedFor (taken: Pick<Taken, 'found' | 'changed' | 'explained' | 'undelimited' | 'known'>): boolean {
  if ((taken.undelimited ?? 0) > 0) return false;
  const reasons = taken.found.length + (taken.known ?? 0);
  if (taken.changed === 0) return reasons === 0;
  return reasons > 0 && (taken.explained ?? taken.found.length) >= taken.changed;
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
  // Depth -1: the walkers above start at 0 on each field.
  const changed = changedStrings(content, taken.value, -1);
  return { cleaned: changed === 0 ? null : taken.value, found: taken.found, changed, explained: taken.explained, undelimited: taken.undelimited, known: taken.known, cut: taken.cut };
}

/** Marks a property to remove (its whole value was a token). */
const DROP = Symbol('drop');

/**
 * `value` (an object) without the URL user parts of any string in it, then
 * without the occurrences, as text, of the tokens that may be looked for
 * elsewhere: the user parts of http(s) URLs without a password found in it,
 * those of `extra` (found by the caller; `accessInfo.token`) and `known`
 * (found elsewhere, not reported again here), at least MIN_TOKEN_LENGTH long,
 * and neither equal to nor part of an identity value of `value` (see
 * `identityValues`: such a token could be cut out of a name, an id or a host).
 * A user part of another scheme, or with a password, is removed from its URL
 * only. An occurrence inside a longer run of letters and digits is not cut and
 * counted (`undelimited`): the caller refuses the row. Every place a token is
 * removed is in `found`, attributed to the top-level key holding it.
 * @param describe what a URL user part found in top-level `key` says of its endpoint
 */
function takeEverywhere (
  value: Bag,
  known: readonly string[],
  describe: (key: string, text: string, whole: boolean) => { isEndpoint: boolean; username?: string; accessId?: string },
  extra: FoundCredential[] = []
): { value: Bag; found: FoundCredential[]; explained: number; undelimited: number; known: number; cut: number } {
  const found: FoundCredential[] = [];
  // 1. The tokens: every URL user part, at any depth.
  for (const [key, item] of Object.entries(value)) {
    eachString(item, (text) => {
      for (const { userinfo, url, whole } of takeUrlUserinfo(text).taken) {
        const spreads = url != null && HTTP_URL.test(url) && !userinfo.includes(':');
        found.push({ token: tokenOf(userinfo), endpoint: url, field: fieldName(key), ...describe(key, text, whole), ...(spreads ? {} : { spreads: false as const }) });
      }
    });
  }
  found.push(...extra);
  const own = new Set(found.filter((c) => c.spreads !== false).map((c) => c.token));
  const identity = identityValues(value);
  const tokens = [...new Set([...own, ...known])]
    .filter((t) => t.length >= MIN_TOKEN_LENGTH && !identity.some((v) => v.includes(t.toLowerCase())))
    .sort((a, b) => b.length - a.length); // a token inside another one goes with it
  // 2. The removal, on each string.
  let explained = 0;
  let undelimited = 0;
  let knownCuts = 0;
  let cut = 0;
  const out: Bag = {};
  for (const [key, item] of Object.entries(value)) {
    const clean = (text: string): string | typeof DROP => {
      if (tokens.includes(text)) {
        explained++;
        cut++;
        bare(key, text);
        return DROP;
      }
      let next = takeUrlUserinfo(text).value;
      const userinfo = next !== text;
      let removed = false;
      for (const token of tokens) {
        const c = cutDelimited(next, token);
        undelimited += c.undelimited;
        if (c.cuts === 0) continue;
        next = c.value;
        removed = true;
        bare(key, token);
      }
      if (userinfo || removed) explained++;
      if (removed) cut++;
      return next;
    };
    const cleaned = cleanStrings(item, clean, 0);
    if (cleaned !== DROP) out[key] = cleaned;
  }
  /** A place where a token of this value was removed as text: one entry per token and field. */
  function bare (key: string, token: string): void {
    if (!own.has(token)) { knownCuts++; return; } // found by the caller elsewhere: reported there
    const field = fieldName(key);
    if (found.some((c) => c.token === token && (c.field === field || (c.field === 'accessInfo.token' && field === 'accessInfo')))) return;
    found.push({ token, endpoint: null, field, isEndpoint: false, bare: true });
  }
  return { value: out, found, explained, undelimited, known: knownCuts, cut };
}

/** A URL of the http(s) scheme: its user part is a Pryv token shape. */
const HTTP_URL = /^https?:/i;
/** A letter or a digit: an occurrence next to one is not delimited. */
const WORD_CHAR = /[A-Za-z0-9]/;
/** The authority of a URL inside a text: its host (port included) and its first path segment. */
const URL_AUTHORITY = /[a-z][a-z0-9+.-]{0,31}:\/\/(?:[^\s/?#@"'<>]{1,512}@)?([^\s/?#"'<>@]{1,255})(?:\/([^\s/?#"'<>]{1,255}))?/gi;
const ID_KEY = /^(?:id|username|[A-Za-z]{1,40}Id)$/;

/**
 * The values of `value` that name an account, an event, an access or a host,
 * lower case: the strings under a key `id`, `username` or `<something>Id`, at
 * any depth, and of every URL in any string its host, each host label and its
 * first path segment. A token found that is one of them, or part of one, is
 * not looked for as text: cutting it would damage the name.
 */
function identityValues (value: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, key: string | null, depth: number): void => {
    if (typeof v === 'string') {
      if (key != null && ID_KEY.test(key)) out.add(v.toLowerCase());
      for (const m of v.matchAll(URL_AUTHORITY)) {
        const host = m[1].toLowerCase();
        out.add(host);
        for (const label of host.split(/[.:]/)) if (label !== '') out.add(label);
        if (m[2] != null && m[2] !== '') out.add(m[2].toLowerCase());
      }
      return;
    }
    if (v == null || typeof v !== 'object' || depth >= MAX_DEPTH) return;
    for (const [k, item] of Object.entries(v)) walk(item, Array.isArray(v) ? key : k, depth + 1);
  };
  walk(value, null, -1);
  return [...out];
}

/** `text` without the occurrences of `token` delimited by no letter or digit on either side; the others are counted. */
function cutDelimited (text: string, token: string): { value: string; cuts: number; undelimited: number } {
  let out = '';
  let from = 0;
  let cuts = 0;
  let undelimited = 0;
  for (let i = text.indexOf(token); i >= 0; i = text.indexOf(token, i + token.length)) {
    const before = text[i - 1];
    const after = text[i + token.length];
    if ((before != null && WORD_CHAR.test(before)) || (after != null && WORD_CHAR.test(after))) {
      undelimited++;
      continue;
    }
    out += text.slice(from, i);
    from = i + token.length;
    cuts++;
  }
  return { value: cuts === 0 ? text : out + text.slice(from), cuts, undelimited };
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

/** Calls `visit` on every property name in `value`. */
function eachKey (value: unknown, visit: (k: string) => void, depth: number = 0): void {
  if (value == null || typeof value !== 'object' || depth >= MAX_DEPTH) return;
  for (const [k, item] of Object.entries(value)) {
    if (!Array.isArray(value)) visit(k);
    eachKey(item, visit, depth + 1);
  }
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
  const holds = (s: string): boolean => known.some((t) => s.includes(t));
  for (const [key, value] of Object.entries(cleaned)) {
    let dirty = hasClearCredential(value) || holds(key);
    if (!dirty && known.length > 0) eachString(value, (s) => { if (holds(s)) dirty = true; });
    // A token used as a property name is not removed: reported.
    if (!dirty && known.length > 0) eachKey(value, (k) => { if (holds(k)) dirty = true; });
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
function takeClientDataCopies (clientData: unknown, known: readonly string[] = []): { present: boolean; cleaned: unknown; found: FoundCredential[]; changed: number; explained: number; undelimited: number; known: number; cut: number } {
  const found: FoundCredential[] = [];
  let present = false;
  let explained = 0;
  let undelimited = 0;
  let knownCuts = 0;
  let cut = 0;
  const walk = (value: unknown, depth: number): unknown => {
    if (value == null || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
    if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
    const bag = value as Bag;
    if (isBag(bag.eventData) && bag.eventData.type === REQUEST) {
      present = true;
      const content = takeLegacyCollector(REQUEST, bag.eventData.content);
      found.push(...content.found);
      explained += content.explained ?? 0;
      undelimited += content.undelimited ?? 0;
      cut += content.cut ?? 0;
      const copy: Bag = content.cleaned == null ? bag : { ...bag, eventData: { ...bag.eventData, content: content.cleaned } };
      const whole = takeEverywhere(copy, known, () => ({ isEndpoint: false }), content.found);
      // The content's own entries were given as `extra`: only the new places are added.
      found.push(...whole.found.filter((c) => !content.found.includes(c)));
      explained += whole.explained;
      undelimited += whole.undelimited;
      knownCuts += whole.known;
      cut += whole.cut;
      return whole.value;
    }
    return Object.fromEntries(Object.entries(bag).map(([k, v]) => [k, walk(v, depth + 1)]));
  };
  const next = walk(clientData, 0);
  const changed = changedStrings(clientData, next, -1);
  return { present, cleaned: changed === 0 ? null : next, found, changed, explained, undelimited, known: knownCuts, cut };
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
