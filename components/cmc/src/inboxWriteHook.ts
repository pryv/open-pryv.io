/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * CMC plugin: events.create middleware that validates writes to
 * `:_cmc:inbox` (the one-shot lifecycle delivery stream).
 *
 * Behaviour:
 *   - Passthrough for events whose streamIds don't include :_cmc:inbox.
 *   - For inbox writes, the actor's access (context.access) MUST be a
 *     relationship access (`clientData.cmc.role` one of
 *     `RELATIONSHIP_ROLES`: `counterparty`, or `member` for a membership).
 *     Without it: reject with `cmc-not-counterparty`. (App tokens and
 *     personal tokens cannot write directly into :_cmc:inbox.)
 *   - The event type MUST be one a peer delivers on the inbox
 *     (`EVENT_TYPES_INBOX`: consent/request-cmc, consent/revoke-cmc,
 *     consent/back-channel-cmc). Other types, an accept or a refuse
 *     included (those arrive only on the capability's responses stream):
 *     reject with `cmc-event-type-not-allowed`.
 *   - On success, stamp `content.from` server-side from the access's
 *     stored counterparty identity (`clientData.cmc.counterparty`), so
 *     senders can't forge the from-field.
 *   - On a revoke, drop the fields only the receiving server writes
 *     (`REVOKE_RECEIVER_OWNED_FIELDS`: its own access ids, the ids it tore
 *     down, the `superseded` marker). The handler sets them from its own
 *     decision; a sender's value never reaches the stored arrival.
 *
 * The plugin's outbound HTTPS deliveries reach this hook through the
 * relationship access token: that is how request, revoke and back-channel
 * events get into the recipient's :_cmc:inbox (chat and system messages go
 * to the per-peer chats / collectors streams instead). App code never writes
 * to :_cmc:inbox directly.
 */

const C = require('./constants.ts');

type ErrorFactory = {
  invalidOperation: (message: string, details?: Record<string, unknown>) => Error;
  forbidden?: (message?: string, details?: Record<string, unknown>) => Error;
};

type Deps = { errors: ErrorFactory };

type MwContext = {
  newEvent?: { streamIds?: string[]; type?: string; content?: Record<string, unknown> | null; [k: string]: unknown };
  access?: { clientData?: { cmc?: { role?: string; counterparty?: { username?: string; host?: string } } } };
  cmc?: Record<string, unknown>;
  [k: string]: unknown;
};
type MwNext = (err?: unknown) => void;
type Middleware = (context: MwContext, params: unknown, result: unknown, next: MwNext) => unknown | Promise<unknown>;

/**
 * Returns the middleware. Inserts at the same point in the events.create
 * chain as the other CMC hooks (after verifyCanCreateEventsOnStream,
 * before the account-stream and persist middleware).
 */
function createInboxWriteHook (deps: Deps): Middleware {
  return function cmcInboxWriteHook (context, _params, _result, next) {
    const event = context?.newEvent;
    if (event == null) return next();
    const streamIds: string[] = Array.isArray(event.streamIds) ? event.streamIds : [];
    if (!streamIds.includes(C.NS_INBOX)) return next();

    // The access must be a relationship access: a counterparty-marked shared
    // access, or a membership access (a member's plugin delivers its
    // back-channel and its revoke to the group's inbox through it).
    const accessCmc = context?.access?.clientData?.cmc;
    if (accessCmc == null || !C.RELATIONSHIP_ROLES.includes(accessCmc.role)) {
      return next(deps.errors.invalidOperation(
        'Writes to ' + C.NS_INBOX + ' require a counterparty-marked shared access',
        { id: 'cmc-not-counterparty', streamId: C.NS_INBOX }
      ));
    }

    // The event type must be one a peer delivers on the inbox.
    if (typeof event.type !== 'string' || !C.EVENT_TYPES_INBOX.includes(event.type)) {
      const viaResponses = event.type === C.ET_ACCEPT || event.type === C.ET_REFUSE;
      return next(deps.errors.invalidOperation(
        'Event type "' + event.type + '" is not ' + (viaResponses ? 'delivered on ' : 'allowed in ') + C.NS_INBOX +
          (viaResponses ? '; it reaches the requester through the capability responses stream' : ''),
        { id: 'cmc-event-type-not-allowed', eventType: event.type, allowed: C.EVENT_TYPES_INBOX }
      ));
    }

    // Stamp content.from from the access's stored counterparty identity.
    // Senders cannot forge this: even if they include a from-field in
    // the body, the server overwrites with the access's identity.
    const counterparty = accessCmc.counterparty;
    if (counterparty?.username == null || counterparty?.host == null) {
      return next(deps.errors.invalidOperation(
        'Counterparty access is missing identity (clientData.cmc.counterparty.{username,host})',
        { id: 'cmc-counterparty-identity-missing' }
      ));
    }

    const content: Record<string, unknown> = { ...(event.content || {}) };
    // A revoke's receiver-owned fields describe THIS account (what it holds
    // for the relationship, what it tore down, whether it dropped the notice
    // as stale): the handler writes them, a sender's value is dropped here.
    if (event.type === C.ET_REVOKE) {
      for (const field of C.REVOKE_RECEIVER_OWNED_FIELDS) delete content[field];
    }
    event.content = {
      ...content,
      from: { username: counterparty.username, host: counterparty.host },
    };
    context.newEvent = event;
    context.cmc = context.cmc || {};
    context.cmc.inboxWrite = {
      counterparty: { username: counterparty.username, host: counterparty.host },
    };

    next();
  };
}

export { createInboxWriteHook };
