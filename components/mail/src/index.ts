/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * In-process mail façade.
 *
 * Shape:
 *   - `init(opts)` wires the delivery adapter + repository on first call (a
 *     second call is ignored). With `services.email.method: in-process`, the
 *     API server's mail helper calls it in a worker at its first send, once
 *     PlatformDB is ready; `bin/mail.js send-test` calls it too.
 *   - `isActive()` true only after a successful init.
 *   - `send({ type, lang, recipient, substitutions })` renders + delivers.
 *     Silent no-op (returns `{ sent: false, skipped: 'not-active' }`) when
 *     the module wasn't initialised. Throws `invalid-request-structure` when
 *     `type` or `recipient.email` is missing or `type` is not a path segment,
 *     `unknown-resource` when no template is found in the language or the
 *     default one (a missing or unusable `lang` is read as `en`).
 *   - `refresh()` re-materialises the tmp template dir from PlatformDB
 *     (the admin API write path calls this, and every sibling worker on its
 *     invalidation nudge; `bin/mail.js` writes notify no worker).
 */

const { Sender } = require('./Sender.ts');
const { TemplateRepository } = require('./TemplateRepository.ts');
const { createEmailTemplatesDelivery } = require('./emailTemplatesDelivery.ts');
const errors = require('./errors.ts');
const { segmentProblem } = require('./templateValidator.ts');

const { getLogger } = require('@pryv/boiler');
const logger = getLogger('mail');

type Delivery = {
  /** `email-templates`' check for a view file, `<type>/<lang>/<part>.pug`. */
  templateExists: (view: string) => boolean | Promise<boolean>;
  refresh: () => Promise<void>;
  close: () => Promise<void>;
  tmpDir: string;
};
type TemplateRepositoryLike = { find: (type: string, lang: string) => Promise<unknown> };
type SenderLike = { renderAndSend: (template: unknown, substitutions: Record<string, unknown>, recipient: Recipient) => Promise<unknown> };
type MailState = { delivery: Delivery; templateRepository: TemplateRepositoryLike; sender: SenderLike };
type Recipient = { email: string; name?: string; type?: string };
type MailInitOpts = {
  getAllMailTemplates: () => Promise<unknown>;
  smtp: { host?: string; [k: string]: unknown };
  from?: string;
  defaultLang?: string;
  tmpDirRoot?: string;
  /** What the configuration says about templates (templateSet.ts), read at each refresh. */
  rules?: () => import('./templateSet.ts').TemplateRules;
};
type SendParams = {
  type: string;
  lang?: string;
  recipient: Recipient;
  substitutions?: Record<string, unknown>;
};
type IpcMessage = { type?: string; [k: string]: unknown };
type IpcListener = (msg: IpcMessage) => void;

let state: MailState | null = null;
let ipcListener: IpcListener | null = null;

async function init (opts: MailInitOpts): Promise<void> {
  if (state) {
    logger.warn('mail.init called twice — ignoring');
    return;
  }
  const {
    getAllMailTemplates,
    smtp,
    from,
    defaultLang = 'en',
    tmpDirRoot,
    rules
  } = opts || {};

  const delivery: Delivery = await createEmailTemplatesDelivery({ getAllMailTemplates, smtp, from, tmpDirRoot, rules });
  const templateRepository: TemplateRepositoryLike = new TemplateRepository(defaultLang, delivery.templateExists);
  const sender: SenderLike = new Sender(delivery);

  state = { delivery, templateRepository, sender };

  // Cluster workers: subscribe to master's `mail:template-invalidate` broadcast
  // so the local tmp-dir is re-materialised from PlatformDB right after any
  // admin-API PUT/DELETE on this core. There is no periodic refresh: the
  // workers of OTHER cores read the replicated row at their next start (or
  // first mail send), so restart them after editing a template.
  if (typeof process.send === 'function') {
    ipcListener = (msg: IpcMessage) => {
      if (msg && msg.type === 'mail:template-invalidate') {
        refresh().catch((err: Error) => {
          logger.warn('mail:template-invalidate refresh failed: ' + err.message);
        });
      }
    };
    process.on('message', ipcListener);
  }

  logger.info(`ready (defaultLang=${defaultLang}, tmpDir=${delivery.tmpDir})`);
}

function isActive (): boolean {
  return state != null;
}

async function send ({ type, lang, recipient, substitutions }: SendParams): Promise<{ sent: boolean; skipped?: string; result?: unknown }> {
  if (!state) return { sent: false, skipped: 'not-active' };
  if (!type || !recipient || !recipient.email) {
    throw errors.invalidRequestStructure('send: { type, recipient.email } are required');
  }
  // type and lang name directories of the materialised templates.
  const typeProblem = segmentProblem('type', type);
  if (typeProblem != null) throw errors.invalidRequestStructure('send: ' + typeProblem);
  const wantedLang = typeof lang === 'string' ? lang.toLowerCase() : null;
  const usableLang = wantedLang != null && segmentProblem('lang', wantedLang) == null ? wantedLang : 'en';
  const template = await state.templateRepository.find(type, usableLang);
  const result = await state.sender.renderAndSend(template, substitutions || {}, recipient);
  return { sent: true, result };
}

async function refresh (): Promise<void> {
  if (!state) return;
  await state.delivery.refresh();
  logger.info('templates refreshed from PlatformDB');
}

async function close (): Promise<void> {
  if (ipcListener != null) {
    try { process.off('message', ipcListener); } catch (_) { /* never attached */ }
    ipcListener = null;
  }
  if (!state) return;
  await state.delivery.close();
  state = null;
}

/**
 * The account name of a test mail (send-test): a fixed label no new account
 * can take (a reserved word), never the recipient's free text, which a
 * templated address (`https://${USERNAME}.<domain>/`) would put in its host.
 */
const SEND_TEST_USERNAME = 'sample';

/** The variables of a test mail sent to `email` (lower-case names kept for older templates). */
function sendTestSubstitutions (email: string): Record<string, string> {
  return { USERNAME: SEND_TEST_USERNAME, EMAIL: email, username: SEND_TEST_USERNAME, email };
}

// Exposed for tests + admin-surface consumers.
const _internal = {
  get state () { return state; }
};

export { init, isActive, send, refresh, close, sendTestSubstitutions, SEND_TEST_USERNAME, _internal };
