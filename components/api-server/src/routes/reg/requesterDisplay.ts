/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * `requesterDisplay` of an access request (`POST /reg/access`): the name, logo
 * and one purpose line the requesting app declares for itself, shown by the
 * auth page.
 *
 * Nothing proves who sent an access request, so this is a claim: the auth
 * page always shows it as self-declared, next to the raw `requestingAppId`.
 * The core's part is to keep the claim small and inert:
 *
 * - malformed is refused with a message that names the key and never echoes
 *   the value: a wrong shape, a text too long, a text with a control,
 *   invisible, zero-width or bidi-override character, a name without a letter
 *   or digit, a logo that is not https;
 * - not allowed is dropped: a logo whose host is not in `access:logoHosts`
 *   (the user's browser would fetch it from a host the requester picks), or
 *   the whole field when `access:requesterDisplay` is `off`;
 * - texts are stored trimmed and NFC-normalised, the logo in its canonical URL
 *   form (what was checked is what is served); unknown keys are ignored.
 */

import { localizedTextProblem, logoUriProblem, logoAllowed } from 'oauth2/src/clientRegistry.ts';

/** Longest declared name, in UTF-16 code units of the stored form. */
const MAX_NAME_LENGTH = 64;
/** Longest declared purpose line, in UTF-16 code units of the stored form. */
const MAX_PURPOSE_LENGTH = 140;
/** Longest logo URL, in its canonical form (percent-encoding can grow it). */
const MAX_LOGO_URI_LENGTH = 2048;

/**
 * Characters a declared text may not carry, on top of the rules shared with
 * OAuth client names:
 * - every control, format, private-use, surrogate, unassigned, line or
 *   paragraph separator code point (soft hyphen, Arabic letter mark,
 *   invisible operators, tag characters, ...). Zero-width joiner and
 *   non-joiner are format characters: refused on purpose, at the cost of
 *   some Persian and Indic spellings and of emoji ZWJ sequences;
 * - the marks and letters that render as nothing: combining grapheme joiner,
 *   Hangul fillers, Khmer inherent vowels, Mongolian selectors, Braille
 *   blank, variation selectors (U+FE0F only at the start of a text or after
 *   a letter or digit), Khitan filler, musical null notehead.
 * A declared text must not be able to hide text or look empty. `Cn` follows
 * the Unicode version of the runtime. Built from strings so that the marks
 * in a class are not read as combining with their neighbours.
 */
// The classes list single invisible code points on purpose, marks included:
// each one is matched alone, never as part of a combined sequence.
// eslint-disable-next-line no-misleading-character-class
const INVISIBLE_RE = new RegExp([
  String.raw`[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}]`,
  String.raw`[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0]`,
  String.raw`[\ufe00-\ufe0e\u{16fe4}\u{1d159}\u{e0100}-\u{e01ef}]`,
  // Emoji presentation selector: kept after a symbol or emoji, refused at
  // the start of a text or after a letter or digit, where it renders nothing.
  String.raw`(?:^|[\p{L}\p{N}])\ufe0f`
].join('|'), 'u');

/** A declared name carries at least one letter or digit, of any script. */
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;

/** A text, or a map of texts by language code. */
type LocalizedText = string | Record<string, string>;

export type StoredRequesterDisplay = {
  name: LocalizedText;
  logoUri?: string;
  purpose?: LocalizedText;
};

/** `declared`: stored and served; `off`: validated, then dropped. */
export type RequesterDisplayMode = 'declared' | 'off';

export type ParsedRequesterDisplay = { value?: StoredRequesterDisplay } | { error: string };

/**
 * The operator mode: unset is the documented default, `declared`; anything
 * but `declared` or `off` is `off` (the boot warns).
 */
export function requesterDisplayModeOf (setting: unknown): RequesterDisplayMode {
  return setting === undefined || setting === 'declared' ? 'declared' : 'off';
}

/** The `access:logoHosts` allow-list, lower-cased; empty when unset or malformed. */
export function requesterLogoHostsOf (setting: unknown): string[] {
  if (!Array.isArray(setting)) return [];
  return setting.filter((h): h is string => typeof h === 'string' && h.length > 0).map((h) => h.toLowerCase());
}

function textsOf (v: LocalizedText): string[] {
  return typeof v === 'string' ? [v] : Object.values(v);
}

function normalized (v: LocalizedText): LocalizedText {
  const norm = (text: string): string => text.normalize('NFC').trim();
  if (typeof v === 'string') return norm(v);
  const out: Record<string, string> = {};
  for (const [lang, text] of Object.entries(v)) out[lang] = norm(text);
  return out;
}

/**
 * The stored form of a localized text, or null when refused. The characters
 * are checked on the text as sent (a control character anywhere is refused,
 * never trimmed away), under a loose length guard; the length ceiling, in
 * UTF-16 code units, applies to the stored form, after NFC and trim.
 */
function checkedText (v: unknown, maxLength: number, needsLetter: boolean): LocalizedText | null {
  if (localizedTextProblem(v, 4 * maxLength, false) != null) return null;
  if (textsOf(v as LocalizedText).some((t) => INVISIBLE_RE.test(t))) return null;
  const stored = normalized(v as LocalizedText);
  if (localizedTextProblem(stored, maxLength, false) != null) return null;
  // Again on the stored form: trimming can bring a selector to the start.
  if (textsOf(stored).some((t) => INVISIBLE_RE.test(t))) return null;
  if (needsLetter && !textsOf(stored).every((t) => LETTER_OR_DIGIT_RE.test(t))) return null;
  return stored;
}

function textMessage (key: string, maxLength: number, needsLetter: boolean): string {
  return `requesterDisplay.${key} must be a text of 1 to ${maxLength} UTF-16 code units once trimmed ` +
    '(most characters count one, emoji two)' + (needsLetter ? ' with at least one letter or digit' : '') +
    ', or a map of such texts by language code (e.g. en, fr, de-CH); control, format, invisible ' +
    'and line-separator characters are refused';
}

/**
 * Parse the `requesterDisplay` of a new access request. `raw` null or
 * undefined is "not sent" (no value, no error).
 */
export function parseRequesterDisplay (raw: unknown, opts: { mode: RequesterDisplayMode; logoHosts: string[] }): ParsedRequesterDisplay {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'requesterDisplay must be an object { name, logoUri?, purpose? }' };
  }
  const input = raw as Record<string, unknown>;

  if (input.name == null) return { error: 'requesterDisplay.name is required' };
  const name = checkedText(input.name, MAX_NAME_LENGTH, true);
  if (name == null) return { error: textMessage('name', MAX_NAME_LENGTH, true) };
  const value: StoredRequesterDisplay = { name };

  if (input.logoUri != null) {
    // Kept in the form the host was checked on: a reader with another URL
    // parser must not find another host in the string it is served.
    const href = logoUriProblem(input.logoUri) == null ? new URL(input.logoUri as string).href : null;
    if (href == null || href.length > MAX_LOGO_URI_LENGTH) {
      return { error: `requesterDisplay.logoUri must be an https URL of at most ${MAX_LOGO_URI_LENGTH} characters, with no user information and no fragment` };
    }
    if (logoAllowed(href, opts.logoHosts)) value.logoUri = href;
  }

  if (input.purpose != null) {
    const purpose = checkedText(input.purpose, MAX_PURPOSE_LENGTH, false);
    if (purpose == null) return { error: textMessage('purpose', MAX_PURPOSE_LENGTH, false) };
    value.purpose = purpose;
  }

  // Validated whatever the mode, so the contract an app sees does not depend
  // on the platform it runs against; only `declared` keeps it.
  if (opts.mode !== 'declared') return {};
  return { value };
}
