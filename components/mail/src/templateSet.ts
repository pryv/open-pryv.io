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

/**
 * The templates mails are rendered from, given the stored rows. A refused row
 * is never used, and never loses the mail: every part of its (type, lang) is
 * replaced by the template the release ships for that type and language; a
 * type left without a template in the default language, because of refused
 * rows, gets the shipped English one there. Without a shipped counterpart, a
 * refused subject or html leaves its whole (type, lang) out (a mail needs
 * both), any other refused part itself alone. Nothing stored is changed.
 */
export async function effectiveTemplates (rows: TemplateRow[], rules: TemplateRules = {}): Promise<{ templates: TemplateRow[]; status: RowStatus[] }> {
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
  return { templates, status };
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
