/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateMailTemplate, segmentProblem } from './templateValidator.ts';
import type { ValidationResult } from './templateValidator.ts';

export type TemplateRow = { type: string; lang: string; part: string; pug: string };

/** What this core's configuration says about mail templates (see business/src/emails/sensitiveTemplates.ts). */
export type TemplateRules = {
  /** Hosts a secret template may link to. */
  linkHosts?: readonly string[];
  /** Configured template name to the name it has in the shipped set, for the renamed ones. */
  shippedTypes?: Readonly<Record<string, string>>;
  defaultLang?: string;
};

/** The template set shipped with this release. */
export const SHIPPED_TEMPLATES_DIR = resolve(import.meta.dirname, '../templates');

export type RowStatus = ValidationResult & {
  row: TemplateRow;
  /** Whether a send of this type uses the row (false: refused, or its other part is). */
  inUse: boolean;
  /** `type/lang` of the shipped template used in its place, when there is one. */
  replacedBy: string | null;
};

const isSegment = (value: unknown): boolean => segmentProblem('', value) == null;

/** The shipped parts of a type in a language, when the release has both and they are allowed; else null. */
async function shippedParts (type: string, lang: string, rules: TemplateRules): Promise<Array<{ part: string; pug: string }> | null> {
  const parts = [];
  for (const part of ['subject', 'html']) {
    const pug = await readShipped(type, lang, part, rules);
    if (pug == null || !validateMailTemplate({ type, lang, part, pug }, rules).ok) return null;
    parts.push({ part, pug });
  }
  return parts;
}

/** The name a type has in the shipped set. */
function shippedType (type: string, rules: TemplateRules): string {
  return Object.hasOwn(rules.shippedTypes ?? {}, type) ? rules.shippedTypes![type] : type;
}

/** The source the release ships for a row's type (its configured name mapped back), or null. */
export async function readShipped (type: string, lang: string, part: string, rules: TemplateRules = {}): Promise<string | null> {
  if (![type, lang, part].every(isSegment)) return null;
  try {
    return await readFile(join(SHIPPED_TEMPLATES_DIR, shippedType(type, rules), lang, part + '.pug'), 'utf8');
  } catch { return null; }
}

/** A mail type sent from the shipped set because the store holds no template for it in the default language. */
export type ShippedFallback = {
  type: string;
  lang: string;
  /** `type/lang` of the shipped template it is sent from. */
  from: string;
};

/**
 * The mail types this core sends, by the names it sends them under: each
 * renamed type's configured name (`rules.shippedTypes`), and every other type
 * the release ships under its own name.
 */
async function typesSent (rules: TemplateRules): Promise<string[]> {
  const renamed = rules.shippedTypes ?? {};
  const targets = new Set(Object.values(renamed));
  const types = new Set(Object.keys(renamed).filter(isSegment));
  let shipped: string[] = [];
  try { shipped = await listDirs(SHIPPED_TEMPLATES_DIR); } catch { /* no shipped set: nothing to add */ }
  for (const type of shipped) if (!targets.has(type)) types.add(type);
  return [...types].sort();
}

/** The languages the release ships a type in (its configured name mapped back). */
async function shippedLanguages (type: string, rules: TemplateRules): Promise<string[]> {
  const shipped = shippedType(type, rules);
  if (!isSegment(shipped)) return [];
  try { return (await listDirs(join(SHIPPED_TEMPLATES_DIR, shipped))).filter(isSegment).sort(); } catch { return []; }
}

/**
 * The templates mails are rendered from, given the stored rows. A refused row
 * is never used, and never loses the mail: every part of its (type, lang) is
 * replaced by the template the release ships for that type and language; a
 * type left without a template in the default language, because of refused
 * rows, gets the shipped English one there. Without a shipped counterpart, a
 * refused subject or html leaves its whole (type, lang) out (a mail needs
 * both), any other refused part itself alone. Nothing stored is changed.
 *
 * With `fillMissing` (the send path, and what reports on it), a type this
 * core sends (see `typesSent`) with no stored row at all (a type added by a
 * later release, or one deleted) gets the shipped template of every language
 * the release ships it in, as a seed would have given. A type with stored
 * rows but no subject and html in the default language, refused rows aside,
 * gets the shipped template of the default language there only (its other
 * languages fall back to that one). In both cases the default language gets
 * the English template when the release ships none in it. Each is listed in
 * `fallback`. Stored rows still win; a stored row of the default language
 * left without its other part is not used. The seeder leaves it off: it
 * stores what its directory holds, nothing more.
 */
export async function effectiveTemplates (rows: TemplateRow[], rules: TemplateRules = {}, options: { fillMissing?: boolean } = {}): Promise<{ templates: TemplateRow[]; status: RowStatus[]; fallback: ShippedFallback[] }> {
  const defaultLang = rules.defaultLang ?? 'en';
  const status: RowStatus[] = rows.map((row) => {
    const result = validateMailTemplate(row, rules);
    return { ...result, row, inUse: result.ok, replacedBy: null };
  });
  let templates: TemplateRow[] = [];
  const refusedTypes = new Set<string>();
  const groups = new Map<string, RowStatus[]>();
  for (const s of status) {
    const { type, lang, part } = s.row;
    if (![type, lang, part].every(isSegment)) continue;
    const key = type + '/' + lang;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  for (const group of groups.values()) {
    const { type, lang } = group[0].row;
    const shipped = group.some((s) => !s.ok) ? await shippedParts(type, lang, rules) : null;
    if (shipped != null) {
      for (const s of group) Object.assign(s, { inUse: false, replacedBy: shippedType(type, rules) + '/' + lang });
      for (const { part, pug } of shipped) templates.push({ type, lang, part, pug });
      continue;
    }
    if (group.some((s) => !s.ok)) refusedTypes.add(type);
    if (group.some((s) => !s.ok && (s.row.part === 'subject' || s.row.part === 'html'))) for (const s of group) s.inUse = false;
    for (const s of group) if (s.inUse) templates.push(s.row);
  }
  for (const type of refusedTypes) {
    const inDefault = (t: TemplateRow) => t.type === type && t.lang === defaultLang;
    if (['subject', 'html'].every((part) => templates.some((t) => inDefault(t) && t.part === part)) || !isSegment(defaultLang)) continue;
    const shipped = await shippedParts(type, 'en', rules);
    if (shipped == null) continue;
    templates = templates.filter((t) => !inDefault(t));
    for (const { part, pug } of shipped) templates.push({ type, lang: defaultLang, part, pug });
    // A refused row already replaced by the shipped template of its own language keeps that status.
    for (const s of status) {
      if (s.row.type === type && ((!s.ok && s.replacedBy == null) || s.row.lang === defaultLang)) Object.assign(s, { inUse: false, replacedBy: shippedType(type, rules) + '/en' });
    }
  }
  const fallback: ShippedFallback[] = [];
  if (options.fillMissing === true && isSegment(defaultLang)) {
    for (const type of await typesSent(rules)) {
      // Nothing stored for the type at all: every language the release ships,
      // as a seed would have given.
      if (!rows.some((r) => r.type === type)) {
        for (const lang of await shippedLanguages(type, rules)) {
          if (lang === defaultLang) continue; // filled below
          const shipped = await shippedParts(type, lang, rules);
          if (shipped == null) continue;
          for (const { part, pug } of shipped) templates.push({ type, lang, part, pug });
          fallback.push({ type, lang, from: shippedType(type, rules) + '/' + lang });
        }
      }
      const inDefault = (t: TemplateRow) => t.type === type && t.lang === defaultLang;
      if (['subject', 'html'].every((part) => templates.some((t) => inDefault(t) && t.part === part))) continue;
      let lang = defaultLang;
      let shipped = await shippedParts(type, lang, rules);
      if (shipped == null && lang !== 'en') {
        lang = 'en';
        shipped = await shippedParts(type, lang, rules);
      }
      if (shipped == null) continue;
      const from = shippedType(type, rules) + '/' + lang;
      templates = templates.filter((t) => !inDefault(t));
      for (const { part, pug } of shipped) templates.push({ type, lang: defaultLang, part, pug });
      for (const s of status) {
        if (s.inUse && s.row.type === type && s.row.lang === defaultLang) Object.assign(s, { inUse: false, replacedBy: from });
      }
      fallback.push({ type, lang: defaultLang, from });
    }
  }
  return { templates, status, fallback };
}

/**
 * Of `needed` (the mails switched on, by the name each is sent under), those
 * left without a subject and html in `lang` among `templates`: neither stored
 * nor shipped, their sends fail.
 */
export function mailsWithoutTemplate<T extends { type: string }> (templates: TemplateRow[], needed: T[], lang: string): T[] {
  return needed.filter(({ type }) => !['subject', 'html'].every((part) => templates.some((t) => t.type === type && t.lang === lang && t.part === part)));
}

/**
 * The boot's lines about the template set (`effectiveTemplates` with
 * `fillMissing`): of the mails switched on (`needed`), those sent from the
 * shipped set because the store has none, and those left without any
 * template in the default language.
 */
export function coverageWarnings (templates: TemplateRow[], fallback: ShippedFallback[], needed: Array<{ label: string; type: string }>, defaultLang: string): string[] {
  const lines: string[] = [];
  // Only the mails switched on: one switched off is never sent, whatever its template.
  const sent = new Set(needed.map((m) => m.type));
  const listed = fallback.filter((f) => sent.has(f.type));
  if (listed.length > 0) {
    const byType = new Map<string, string[]>();
    for (const f of listed) {
      const shown = f.from === f.type + '/' + f.lang ? f.lang : `${f.lang} from shipped ${f.from}`;
      byType.set(f.type, [...(byType.get(f.type) ?? []), shown]);
    }
    lines.push('mail templates not in the platform store, sent from the templates shipped with this release: ' +
      [...byType].map(([type, langs]) => `${type} (${langs.join(', ')})`).join(', ') + '. To send your own text, store it with ' +
      'bin/mail.js templates set (or templates seed --from <dir>); to stop a mail, switch it off (services.email.send<Kind>: false)');
  }
  const missing = mailsWithoutTemplate(templates, needed, defaultLang);
  if (missing.length > 0) {
    lines.push(`mails switched on without a template in the default language ${defaultLang} (neither in the platform store nor shipped ` +
      'with this release): every send of them fails until one is added with bin/mail.js templates set: ' +
      missing.map((m) => `${m.label} (template ${m.type})`).join(', '));
  }
  return lines;
}

/** The `<type>/<lang>/<part>.pug` files of a directory, as rows. */
export async function readTemplatesDir (root: string): Promise<TemplateRow[]> {
  const rows: TemplateRow[] = [];
  for (const type of await listDirs(root)) {
    for (const lang of await listDirs(join(root, type))) {
      for (const file of await readdir(join(root, type, lang))) {
        if (!file.endsWith('.pug')) continue;
        rows.push({ type, lang, part: file.replace(/\.pug$/, ''), pug: await readFile(join(root, type, lang, file), 'utf8') });
      }
    }
  }
  return rows;
}

async function listDirs (parent: string): Promise<string[]> {
  return (await readdir(parent, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
}
