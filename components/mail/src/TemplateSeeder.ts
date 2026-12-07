/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * One-shot bootstrap helper: when PlatformDB has no mail templates yet,
 * walk an on-disk Pug directory and load every template file into
 * PlatformDB under the `mail-template/<type>/<lang>/<part>` keyspace.
 *
 * Directory shape expected (same as the standalone service-mail ships):
 *     <rootDir>/<type>/<lang>/subject.pug
 *     <rootDir>/<type>/<lang>/html.pug
 *
 * Idempotent: if any `mail-template/*` row already exists, the seeder
 * is a no-op. Re-seeding after the first boot is the job of `bin/mail.js`
 * (its `seed` overwrites existing rows) and of the admin API.
 *
 * A file that is not allowed is not seeded: the template shipped with the
 * release is, in its place (see templateSet.ts).
 */

const fs = require('node:fs/promises');

const { getLogger } = require('@pryv/boiler');
const { describe } = require('./templateValidator.ts');
const { effectiveTemplates, readTemplatesDir } = require('./templateSet.ts');
const logger = getLogger('mail-template-seeder');

type PlatformDBLike = {
  getAllMailTemplates: () => Promise<unknown[]>;
  setMailTemplate: (type: string, lang: string, part: string, pug: string) => Promise<unknown>;
};
type TemplateRules = import('./templateSet.ts').TemplateRules;
type SeedResult = { seeded: boolean; count: number; reason?: string };

/**
 * @param opts.platformDB  the PlatformDB instance (setMailTemplate + getAllMailTemplates)
 * @param opts.templatesRootDir  absolute path to the Pug root
 * @param [opts.rules]  what the configuration says about templates (templateSet.ts)
 * @returns `seeded: false` with a `reason` (`templatesRootDir-not-set`,
 *   `already-seeded` with the stored row count, `root-unreadable`), else the
 *   count of rows written.
 */
async function seedIfEmpty ({ platformDB, templatesRootDir, rules }: { platformDB: PlatformDBLike; templatesRootDir: string; rules?: TemplateRules }): Promise<SeedResult> {
  if (!platformDB) throw new Error('TemplateSeeder: platformDB is required');
  if (!templatesRootDir) {
    return { seeded: false, count: 0, reason: 'templatesRootDir-not-set' };
  }

  const existing = await platformDB.getAllMailTemplates();
  if (existing.length > 0) {
    logger.debug(`PlatformDB already holds ${existing.length} mail-template row(s); skipping seed`);
    return { seeded: false, count: existing.length, reason: 'already-seeded' };
  }

  try {
    await fs.access(templatesRootDir);
  } catch (_) {
    logger.warn(`templatesRootDir '${templatesRootDir}' is not readable; skipping seed`);
    return { seeded: false, count: 0, reason: 'root-unreadable' };
  }

  const { templates, status } = await effectiveTemplates(await readTemplatesDir(templatesRootDir), rules);
  const refused = status.filter((s: { ok: boolean }) => !s.ok);
  for (const { row, problems, replacedBy } of refused) {
    logger.warn(`not seeding mail template ${describe(row)}: ${problems.join('; ')}` + (replacedBy != null ? ` (the shipped ${replacedBy} is seeded in its place)` : ''));
  }
  for (const { type, lang, part, pug } of templates) await platformDB.setMailTemplate(type, lang, part, pug);
  logger.info(`seeded ${templates.length} mail-template row(s) from ${templatesRootDir}` + (refused.length > 0 ? ` (${refused.length} refused)` : ''));
  return { seeded: true, count: templates.length };
}

export { seedIfEmpty };
