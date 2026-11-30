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
 * - malformed (wrong shape, too long, control, invisible, zero-width or
 *   bidi-override characters, a logo that is not https) is refused with a message that
 *   names the key and never echoes the value;
 * - not allowed is dropped: a logo whose host is not in `access:logoHosts`
 *   (the user's browser would fetch it from a host the requester picks), or
 *   the whole field when `access:requesterDisplay` is `off`;
 * - texts are stored trimmed and NFC-normalised; unknown keys are ignored.
 */

import { localizedTextProblem, logoUriProblem, logoAllowed } from 'oauth2/src/clientRegistry.ts';

/** Longest declared name, in characters. */
const MAX_NAME_LENGTH = 64;
/** Longest declared purpose line, in characters. */
const MAX_PURPOSE_LENGTH = 140;

/**
 * Characters a declared text may not carry, on top of the rules shared with
 * OAuth client names: every control, format, private-use, surrogate,
 * unassigned, line or paragraph separator code point (soft hyphen, Arabic
 * letter mark, invisible operators, tag characters, ...), and the blank
 * letters that render as nothing (combining grapheme joiner, Hangul fillers,
 * Khmer inherent vowels, Mongolian selectors, Braille blank). A declared name
 * must not be able to hide text or look empty. The combining marks among
 * them sit outside the character class, where they cannot combine with a
 * neighbour of the class.
 */
const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}\u115f\u1160\u180e\u2800\u3164\uffa0]|\u034f|\u17b4|\u17b5|\u180b|\u180c|\u180d|\u180f/u;

/**
 * Whether every text of `v` is free of invisible characters. Any one of them
 * refuses the text, so a text blank once they are removed is refused too.
 */
function visibleTexts (v: unknown): boolean {
  const texts = typeof v === 'string' ? [v] : Object.values(v as Record<string, unknown>);
  return texts.every((t) => typeof t === 'string' && !INVISIBLE_RE.test(t));
}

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

/** The operator mode; anything but `declared` or `off` is `off` (the boot warns). */
export function requesterDisplayModeOf (setting: unknown): RequesterDisplayMode {
  return setting === 'declared' ? 'declared' : 'off';
}

/** The `access:logoHosts` allow-list, lower-cased; empty when unset or malformed. */
export function requesterLogoHostsOf (setting: unknown): string[] {
  if (!Array.isArray(setting)) return [];
  return setting.filter((h): h is string => typeof h === 'string' && h.length > 0).map((h) => h.toLowerCase());
}

function normalizedText (text: string): string {
  return text.normalize('NFC').trim();
}

function normalized (v: LocalizedText): LocalizedText {
  if (typeof v === 'string') return normalizedText(v);
  const out: Record<string, string> = {};
  for (const [lang, text] of Object.entries(v)) out[lang] = normalizedText(text);
  return out;
}

/**
 * The stored form of a localized text, or null when refused. Checked as sent
 * (a control character anywhere is refused, not cleaned) and again once
 * normalised.
 */
function checkedText (v: unknown, maxLength: number): LocalizedText | null {
  if (localizedTextProblem(v, maxLength, false) != null) return null;
  if (!visibleTexts(v)) return null;
  const stored = normalized(v as LocalizedText);
  if (localizedTextProblem(stored, maxLength, false) != null) return null;
  return stored;
}

function textMessage (key: string, maxLength: number): string {
  return `requesterDisplay.${key} must be a text of 1 to ${maxLength} characters, or a map of such texts ` +
    'by language code (e.g. en, fr, de-CH), with no control, invisible, zero-width or bidi-override characters';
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
  const name = checkedText(input.name, MAX_NAME_LENGTH);
  if (name == null) return { error: textMessage('name', MAX_NAME_LENGTH) };
  const value: StoredRequesterDisplay = { name };

  if (input.logoUri != null) {
    if (logoUriProblem(input.logoUri) != null) {
      return { error: 'requesterDisplay.logoUri must be an https URL of at most 2048 characters, with no user information and no fragment' };
    }
    if (logoAllowed(input.logoUri, opts.logoHosts)) value.logoUri = input.logoUri as string;
  }

  if (input.purpose != null) {
    const purpose = checkedText(input.purpose, MAX_PURPOSE_LENGTH);
    if (purpose == null) return { error: textMessage('purpose', MAX_PURPOSE_LENGTH) };
    value.purpose = purpose;
  }

  // Validated whatever the mode, so the contract an app sees does not depend
  // on the platform it runs against; only `declared` keeps it.
  if (opts.mode !== 'declared') return {};
  return { value };
}
