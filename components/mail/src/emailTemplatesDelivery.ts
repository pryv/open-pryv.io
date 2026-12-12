/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
type RenderedMessage = { subject?: unknown } & Record<string, unknown>;
interface EmailTemplatesInstance {
  send (...args: unknown[]): Promise<unknown>;
  templateExists (...args: unknown[]): boolean | Promise<boolean>;
  renderAll (...args: unknown[]): Promise<RenderedMessage>;
  getTemplatePath (view: string): Promise<{ filePath: string }>;
  juiceResources (html: string): Promise<string>;
}
const EmailTemplates: new (config: Record<string, unknown>) => EmailTemplatesInstance = require('email-templates');
const pug: { renderFile: (file: string, locals: Record<string, unknown>) => string } = require('pug');
const { describe } = require('./templateValidator.ts');
const { effectiveTemplates } = require('./templateSet.ts');

const { getLogger } = require('@pryv/boiler');
const logger = getLogger('mail-delivery');

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: '\u00a0' };
const ENTITY_RE = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));/g;
// Line breaks and the other control characters: none may reach a header.
const SUBJECT_BREAKS_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g; // eslint-disable-line no-control-regex

function codePointText (codePoint: number, entity: string): string {
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return entity;
  return String.fromCodePoint(codePoint);
}

/**
 * The subject as plain text. Pug renders `subject.pug` as HTML, so the text
 * it interpolates comes out escaped (`Tom &amp; Co`), but a subject is a
 * header, never read as HTML: the entities are decoded once (a literal
 * `&amp;` in the text stays `&amp;`). Then every line break or other control
 * character becomes one space, so a decoded `&#10;` or an interpolated value
 * cannot start another header.
 */
function plainTextSubject (rendered: string): string {
  const decoded = rendered.replace(ENTITY_RE, (entity: string, dec?: string, hex?: string, name?: string) => {
    if (dec != null) return codePointText(Number.parseInt(dec, 10), entity);
    if (hex != null) return codePointText(Number.parseInt(hex, 16), entity);
    return NAMED_ENTITIES[name as string] ?? entity;
  });
  return decoded.replace(SUBJECT_BREAKS_RE, ' ').trim();
}

/** `email-templates` whose rendered subject is plain text (see `plainTextSubject`) and whose failed render only fails its send. */
class PlainSubjectEmailTemplates extends EmailTemplates {
  async renderAll (...args: unknown[]): Promise<RenderedMessage> {
    const message = await super.renderAll(...args);
    if (typeof message?.subject === 'string') message.subject = plainTextSubject(message.subject);
    return message;
  }

  // The inherited one calls the engine twice and drops the first promise: a
  // template that fails to render is then an unhandled rejection too, which
  // ends the worker.
  async render (view: string, locals: Record<string, unknown> = {}): Promise<string> {
    const { filePath } = await this.getTemplatePath(view);
    return await this.juiceResources(pug.renderFile(filePath, locals));
  }
}

/**
 * The bound, in milliseconds, of each wait of the SMTP transport (opening the
 * connection, the server's greeting, any silence afterwards) when the
 * configuration sets none: a relay that stops answering fails the send
 * within it instead of holding the request for minutes (nodemailer's own
 * defaults are 2 and 10 minutes). Mutable for tests.
 */
const _internal = { smtpTimeoutMs: 30 * 1000 };
const SMTP_TIMEOUT_KEYS = ['connectionTimeout', 'greetingTimeout', 'socketTimeout'];

/** The transport configuration with `SMTP_TIMEOUT_KEYS` set where it sets none (a transport object is left as is). */
function withTimeouts (smtp: Record<string, unknown>): Record<string, unknown> {
  if (typeof smtp.sendMail === 'function' || typeof smtp.send === 'function') return smtp;
  const out = { ...smtp };
  for (const key of SMTP_TIMEOUT_KEYS) {
    if (typeof out[key] !== 'number') out[key] = _internal.smtpTimeoutMs;
  }
  return out;
}

type TemplateRow = import('./templateSet.ts').TemplateRow;
type TemplateRules = import('./templateSet.ts').TemplateRules;
type RowStatus = import('./templateSet.ts').RowStatus;
type ShippedFallback = import('./templateSet.ts').ShippedFallback;
type MailFrom = string | { name?: string; address: string };
type DeliveryOpts = {
  getAllMailTemplates: () => Promise<TemplateRow[]>;
  smtp: Record<string, unknown>;
  from?: MailFrom;
  tmpDirRoot?: string;
  rules?: () => TemplateRules;
};
type DeliveryReturn = {
  send: (...args: unknown[]) => Promise<unknown>;
  templateExists: (...args: unknown[]) => boolean | Promise<boolean>;
  refresh: () => Promise<void>;
  close: () => Promise<void>;
  tmpDir: string;
};

/**
 * Adapter that makes the `email-templates` npm module (on-disk Pug renderer)
 * read from PlatformDB instead. Strategy: materialize the PlatformDB rows
 * (the allowed ones, see templateSet.ts) to a process-local tmp directory on
 * init, instantiate `email-templates` with `views.root` pointing at that tmp
 * dir, and re-materialize on demand when templates change.
 *
 * Each refresh materialises into a NEW directory with a new renderer, then
 * swaps them in, so a send never reads a half-written set (the
 * compiled-template cache is off, see `views.locals`). The previous directory
 * stays until the next refresh, for a send still reading it.
 *
 * This avoids forking `email-templates` while still keeping PlatformDB as
 * the authoritative template store cluster-wide.
 *
 * @param opts.getAllMailTemplates   async () → Array<{ type, lang, part, pug }>
 * @param opts.smtp                  nodemailer-compatible transport config, or
 *          a transport instance (see `withTimeouts`)
 * @param opts.from                  default `from` (a string, or name + address)
 * @param [opts.tmpDirRoot]          override tmpdir (tests)
 * @param [opts.rules]               what the configuration says about templates
 *          (templateSet.ts), read at each refresh
 * @returns delivery handle: { send, templateExists, refresh, close, tmpDir }
 *          (signatures are in the TS types above; tmpDir is the current
 *          directory, it changes on refresh)
 */
async function createEmailTemplatesDelivery (opts: DeliveryOpts): Promise<DeliveryReturn> {
  const { getAllMailTemplates, smtp, from } = opts;
  if (typeof getAllMailTemplates !== 'function') {
    throw new Error('emailTemplatesDelivery: getAllMailTemplates function is required');
  }
  if (!smtp) throw new Error('emailTemplatesDelivery: smtp transport config is required');

  const tmpDirRoot = opts.tmpDirRoot || os.tmpdir();

  async function build (): Promise<{ dir: string; renderer: Pick<DeliveryReturn, 'send' | 'templateExists'> }> {
    const dir = await fs.mkdtemp(path.join(tmpDirRoot, 'pryv-mail-'));
    logger.info(`materialising templates under ${dir}`);
    try {
      await materialiseTemplates(dir, getAllMailTemplates, opts.rules?.());
      const renderer = new PlainSubjectEmailTemplates({
        message: { from: formatFrom(from) },
        // No compiled-template cache: every refresh brings new file names, so
        // a cache would only grow. Compiling per send is cheap at mail volume.
        // `pretty` (the default) writes a line break before each block tag, which
        // templateSecrets.ts relies on for the text alternative.
        views: { root: dir, locals: { cache: false, pretty: true } },
        transport: withTimeouts(smtp),
        // Images are left out of the text alternative (the default too):
        // templateSecrets.ts relies on it.
        htmlToText: { selectors: [{ selector: 'img', format: 'skip' }] },
        preview: false,
        send: true,
        // CSS inlining only: never fetch or read a stylesheet, script or image a
        // rendered template points at. `inlineAttribute` is the per-element
        // override (`data-inline` by default) that would force a fetch anyway;
        // it is used as a regular expression, and this one never matches.
        juiceResources: {
          applyStyleTags: false,
          removeStyleTags: false,
          webResources: { relativeTo: dir, images: false, svgs: false, scripts: false, links: false, inlineAttribute: '(?!)' }
        }
      });
      return { dir, renderer };
    } catch (err) {
      await fs.rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  let current = await build();
  let previousDir: string | null = null;
  // Refreshes run one after the other: overlapping ones could finish out of
  // order and leave the older templates in place.
  let queue: Promise<void> = Promise.resolve();
  function enqueue (step: () => Promise<void>): Promise<void> {
    const run = queue.then(step);
    queue = run.catch(() => {});
    return run;
  }

  return {
    send: (...args: unknown[]) => current.renderer.send(...args),
    templateExists: (...args: unknown[]) => current.renderer.templateExists(...args),
    refresh () {
      return enqueue(async () => {
        const next = await build();
        if (previousDir != null) await fs.rm(previousDir, { recursive: true, force: true });
        previousDir = current.dir;
        current = next;
      });
    },
    close () {
      return enqueue(async () => {
        if (previousDir != null) await fs.rm(previousDir, { recursive: true, force: true });
        await fs.rm(current.dir, { recursive: true, force: true });
      });
    },
    get tmpDir () { return current.dir; }
  };
}

/**
 * Walk the PlatformDB template rows and write them to disk mirroring the
 * `<type>/<lang>/<part>.pug` layout `email-templates` expects.
 */
async function materialiseTemplates (tmpDir: string, getAllMailTemplates: () => Promise<TemplateRow[]>, rules?: TemplateRules): Promise<void> {
  const rows = await getAllMailTemplates();
  if (!Array.isArray(rows)) {
    throw new Error('emailTemplatesDelivery: getAllMailTemplates must return an array');
  }
  const wellFormed = rows.filter((row) => {
    if (row && row.type && row.lang && row.part && typeof row.pug === 'string') return true;
    logger.warn('skipping malformed template row', { row });
    return false;
  });
  // Only allowed templates reach the compiler; their segments are plain
  // names, so the paths below stay inside tmpDir. A type missing from the
  // store, or stored without the default language, is sent from the shipped
  // set (templateSet.ts; the master's boot names them once).
  const { templates, status, fallback } = await effectiveTemplates(wellFormed, rules, { fillMissing: true }) as { templates: TemplateRow[]; status: RowStatus[]; fallback: ShippedFallback[] };
  for (const { row, ok, problems, replacedBy } of status) {
    if (!ok) logger.warn(`mail template ${describe(row)} is not used${replacedBy != null ? `, the shipped ${replacedBy} is sent in its place` : ''}: ${problems.join('; ')}`);
  }
  if (fallback.length > 0) logger.debug(`not in the platform store, sent from the shipped set: ${fallback.map((f) => f.type + '/' + f.lang).join(', ')}`);
  for (const { type, lang, part, pug } of templates) {
    const dir = path.join(tmpDir, type, lang);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${part}.pug`), pug, 'utf8');
  }
  logger.debug(`materialised ${templates.length} template file(s)`);
}

function formatFrom (from: MailFrom | undefined): string | undefined {
  if (!from) return undefined;
  if (typeof from === 'string') return from;
  if (from.name && from.address) return `"${from.name}" <${from.address}>`;
  return from.address;
}

export { createEmailTemplatesDelivery, plainTextSubject, _internal };
