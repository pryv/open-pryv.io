/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin — counterparty slug helpers.
 *
 *   counterpartySlug = esc(<username>) '--' esc(<host-slug>)
 *   host-slug        = <host without port, lower case, '.' replaced by '-'>
 *   esc(piece)       = each run of n >= 2 hyphens written with n + 1 hyphens
 *
 * A user name and a host may hold `--` themselves (`ab--cd`, a punycode host
 * `xn--...`). In a slug, a run of 1 hyphen is a hyphen of a name, the single
 * run of exactly 2 is the separator, and a run of n >= 3 is a run of n - 1
 * hyphens of a name (`ab--cd` on `pryv.me`: `ab---cd--pryv-me`). A name
 * without `--` is written as it is.
 *
 * Slug equality is exactly "same user name (lower case) and same host slug".
 * Only the host slug is lossy (port dropped, `.` and `-` merged): that is
 * what counterpartyConflict.ts covers. Both cores of a relationship compute
 * the slug on their own (it is never sent), so the rule is a cross-core
 * contract, mirrored in the client library.
 *
 * No collector slug — the app-code and request scope live in the stream
 * PATH (`:_cmc:apps:<app-code>:<...>:chats:<counterparty-slug>` etc.),
 * not in the slug. This is what enables app-level and per-request-scoped
 * access permissions via natural prefix matching. See README.md.
 */

const SEPARATOR = '--';
const SLUG_PIECE_RE = /^[a-z0-9-]+$/;

function assertNonEmpty (label: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('cmc-slug: ' + label + ' must be a non-empty string');
  }
  return value;
}

function slugifyHost (host: string): string {
  assertNonEmpty('host', host);
  // Strip trailing port (`:3000`) — port doesn't affect cross-account
  // identity. Two users on the same hostname are the same platform
  // regardless of which port their api endpoint listens on.
  const hostNoPort = host.replace(/:\d+$/, '');
  return hostNoPort.toLowerCase().replace(/\./g, '-');
}

function unslugifyHostHint (hostSlug: string): string {
  // NOTE: lossy — we can't tell whether `my-host-example-org` came from
  // `my-host.example.org` or `my.host.example.org`. Callers needing the
  // original host should store it alongside the slug. Use this only as
  // a display fallback.
  return hostSlug.replace(/-/g, '.');
}

function assertSlugPiece (label: string, value: string): void {
  if (!SLUG_PIECE_RE.test(value)) {
    throw new Error(
      'cmc-slug: ' + label + ' "' + value + '" must match ' + SLUG_PIECE_RE.toString()
    );
  }
}

/** One more hyphen in every run of two or more. */
function escapePiece (piece: string): string {
  return piece.replace(/-{2,}/g, (run) => run + '-');
}

/** The reverse of escapePiece, on a piece that holds no run of exactly two. */
function unescapePiece (piece: string): string {
  return piece.replace(/-{3,}/g, (run) => run.slice(1));
}

function counterpartySlug (params: { username: string; host: string }): string {
  const username = assertNonEmpty('username', params.username).toLowerCase();
  assertSlugPiece('username', username);
  const hostSlug = slugifyHost(params.host);
  assertSlugPiece('host-slug', hostSlug);
  // The separator is found back as the run of exactly two hyphens, so a name
  // must not touch it with a hyphen of its own. No verified identity does.
  // Without `--` inside a name the plain concatenation is kept (a relationship
  // recorded before identities were verified may hold one).
  if (username.includes(SEPARATOR) || hostSlug.includes(SEPARATOR)) {
    if (username.endsWith('-')) {
      throw new Error('cmc-slug: username "' + username + '" must not end with a hyphen when a name holds a double hyphen');
    }
    if (hostSlug.startsWith('-')) {
      throw new Error('cmc-slug: host-slug "' + hostSlug + '" must not start with a hyphen when a name holds a double hyphen');
    }
  }
  return escapePiece(username) + SEPARATOR + escapePiece(hostSlug);
}

/** `counterpartySlug`, or null for an identity that cannot be slugged. */
function counterpartySlugOrNull (params: { username: string; host: string }): string | null {
  try {
    return counterpartySlug(params);
  } catch (_e) {
    return null;
  }
}

/** The names of a slug, unescaped (`username` lower case, `hostSlug`). */
function parseCounterpartySlug (slug: string): { username: string; hostSlug: string } {
  assertNonEmpty('slug', slug);
  const separators = [...slug.matchAll(/-+/g)].filter((run) => run[0] === SEPARATOR);
  if (separators.length === 1) {
    const at = separators[0].index;
    const left = slug.slice(0, at);
    const right = slug.slice(at + SEPARATOR.length);
    assertSlugPiece('slug piece', left);
    assertSlugPiece('slug piece', right);
    return { username: unescapePiece(left), hostSlug: unescapePiece(right) };
  }
  // No run of exactly two: a name that touches the separator with a hyphen of
  // its own (`bob` and `-x`: `bob---x`), read as it always was.
  const pieces = slug.split(SEPARATOR);
  if (pieces.length !== 2) {
    throw new Error(
      'cmc-slug: counterparty slug "' + slug + '" must hold exactly one ' +
      'double-hyphen separator'
    );
  }
  for (const piece of pieces) {
    assertSlugPiece('slug piece', piece);
  }
  return { username: pieces[0], hostSlug: pieces[1] };
}

export {
  SEPARATOR,
  slugifyHost,
  unslugifyHostHint,
  counterpartySlug,
  counterpartySlugOrNull,
  parseCounterpartySlug,
};
