/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * OAuth2: the review acts on a client row, shared by the operator CLI
 * (`bin/oauth-client.js`) and the administration routes
 * (`/system/admin/oauth/clients/...`), so that the same act writes the same
 * row whoever does it (only `by`, and a reviewer's `note`, differ).
 *
 * - `approveClient`: validates a developer's client as it stands (its app
 *   review: the digest of its reviewed fields) and, when asked, approves the
 *   changes a registry client is held for (status `review`, or a suspended
 *   client's unapproved changes), as `update --approve` does. The caller
 *   gives the digest it reviewed: a row changed since is refused.
 * - `withdrawReview`: removes a developer's client app review.
 * - `setClientStatus`: suspends or resumes a client (a client under review,
 *   or holding unapproved changes, is not resumed: approve it first).
 * - `readSubmission`, `approveSubmission`, `rejectSubmission`: the submission
 *   a developer's client waits with (`pending`, set by `oauthApps.submit`).
 *   Reading and approving it need the draft event, which lives in the owner's
 *   account: the owner's home core serves them (the caller reads the event and
 *   passes it). Rejecting needs the row only.
 *
 * `pending` is cleared by `approveSubmission`, `rejectSubmission`, and by
 * `approveClient` when the row approved holds the submission (its digest is
 * the submitted one: the content was applied at submit, as for an app without
 * a standing review). A row approved as it stands while its submission holds
 * other content keeps the submission waiting.
 *
 * Each act is a compare-and-set update of the row (`updatePlatformKv`): it
 * never writes over a change it did not read. Each change appends an entry to
 * the row's `statusLog` (`{ at, by, from, to, reason, note?, fields? }`, the
 * last 50): `reason` is the act (`validate`, `unvalidate`, `approve`,
 * `suspend`, `resume`, `reject`), `note` the reviewer's own words when given,
 * `fields` the reviewed fields a submission approved changed. `by` is the
 * acting account id, `admin-key`, or `cli:<user>` for the CLI.
 */

import type { PlatformDB } from '../../../storages/interfaces/platformStorage/PlatformDB.ts';
import type { OAuthClient, ClientStatus, ClientStatusLogEntry, ClientPending } from './storage.ts';
import { updatePlatformKv } from 'business/src/admin/store.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import { MAX_STATUS_LOG, checkedClientRow, vettedValue } from './clientRegistry.ts';
import { validationDigest, VALIDATION_DIGEST_VERSION, VALIDATION_DIGEST_FIELDS } from './clientValidation.ts';
import { canonicalJson } from './scopeGrammar.ts';
import { draftCandidate, appStreamId, DRAFT_EVENT_TYPE } from './developer/apps.ts';
import type { DraftEvent } from './developer/apps.ts';
import { DeveloperError } from './developer/errors.ts';

/** The platform store key family of client rows (as `storage.ts` writes them). */
const PREFIX_CLIENT = 'oauth-client/';

/** A status trail entry as the review acts write it. */
export type ReviewLogEntry = ClientStatusLogEntry & { note?: string };

export type ClientReviewErrorCode =
  | 'unknown-client'
  | 'not-applicable'
  | 'digest-required'
  | 'stale-digest'
  | 'needs-approval'
  | 'invalid-row'
  | 'no-submission'
  | 'submission-gone'
  | 'submission-changed'
  | 'invalid-submission';

/** Why a review act was refused (nothing was written). */
export class ClientReviewError extends Error {
  code: ClientReviewErrorCode;
  data: Record<string, unknown>;
  constructor (code: ClientReviewErrorCode, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ClientReviewError';
    this.code = code;
    this.data = data;
  }
}

/** The row after the act, the row before, and whether anything was written. */
export type ReviewOutcome = { client: OAuthClient; before: OAuthClient; changed: boolean };

type ReviewOptions = {
  /** Who acts, as recorded in the trail and the review. */
  by: string;
  /** The reviewer's own words, kept in the trail entry. */
  note?: string | null;
  /** Whether the caller may act on this row (read inside the update): false answers `unknown-client`. */
  allow?: (row: OAuthClient) => boolean;
  now?: number;
};

export const METADATA_CLIENT_LEVEL = 'is a metadata-document client: its level follows oauth.clientMetadataDocuments.mode ' +
  '(allowList: publisherValidated, any: nonValidated)';
export const OPERATOR_CLIENT_LEVEL = 'was registered by the operator: it is appValidated by rule';

function parseRow (raw: string | null): OAuthClient | null {
  if (raw == null) return null;
  try {
    const v = JSON.parse(raw);
    return v != null && typeof v === 'object' && !Array.isArray(v) && typeof v.clientId === 'string' ? v as OAuthClient : null;
  } catch {
    return null;
  }
}

/** Why a level is not reviewed by hand for this row (its origin), for the refusal messages. */
function originMessage (row: OAuthClient): string {
  return row.origin === 'metadata-document' ? METADATA_CLIENT_LEVEL : OPERATOR_CLIENT_LEVEL;
}

/** The row with one more trail entry (bounded, oldest out). */
function withEntry (row: OAuthClient, entry: { from: ClientStatus; to: ClientStatus; reason: string; fields?: string[] }, opts: ReviewOptions, now: number): OAuthClient {
  const note = typeof opts.note === 'string' && opts.note.length > 0 ? { note: opts.note } : {};
  const log: ReviewLogEntry[] = [...(Array.isArray(row.statusLog) ? row.statusLog : []), { at: now, by: opts.by, ...entry, ...note }];
  return { ...row, statusLog: log.slice(-MAX_STATUS_LOG) };
}

/**
 * The vetted fields changed and not approved since (the `review` entries of
 * the trail after its last `approve`), or null when there are none.
 */
export function unapprovedChanges (row: OAuthClient): string[] | null {
  const log = Array.isArray(row.statusLog) ? row.statusLog : [];
  let lastApprove = -1;
  for (let i = log.length - 1; i >= 0; i--) {
    if (log[i]?.reason === 'approve') { lastApprove = i; break; }
  }
  const pending = log.slice(lastApprove + 1).filter((e) => e?.reason === 'review');
  if (pending.length === 0) return null;
  return [...new Set(pending.flatMap((e) => (Array.isArray(e.fields) ? e.fields : [])))];
}

/**
 * Whether approving this row approves held changes (`update --approve`): a
 * client under review (of any kind: a row left in `review` by an older tool
 * is brought back the same way), or a registry client suspended with
 * unapproved changes.
 */
export function holdsChanges (row: OAuthClient): boolean {
  const status = row.status ?? 'active';
  if (status === 'review') return true;
  return row.kind === 'registry' && status === 'suspended' && unapprovedChanges(row) != null;
}

/**
 * Whether a row waits for a reviewer: a developer's client whose app review
 * does not stand, one with a submission waiting (`pending`), or a client
 * under review.
 */
export function inReviewQueue (row: OAuthClient, reviewStands: boolean): boolean {
  return (row.origin === 'developer' && (!reviewStands || row.pending != null)) || (row.status ?? 'active') === 'review';
}

/**
 * One compare-and-set act on a client row: `decide` answers the next row, or
 * null to change nothing (it may throw a ClientReviewError: nothing written).
 */
async function reviewRow (platform: PlatformDB, clientId: string, opts: ReviewOptions,
  decide: (row: OAuthClient, now: number) => OAuthClient | null): Promise<ReviewOutcome> {
  const unknown = () => new ClientReviewError('unknown-client', 'no client "' + clientId + '"', { clientId });
  if (typeof clientId !== 'string' || clientId.length === 0) throw unknown();
  if (typeof opts.by !== 'string' || opts.by.length === 0 || opts.by.length > 128) throw new Error('review act: by must be 1 to 128 characters');
  const now = opts.now ?? Date.now();
  let before: OAuthClient | null = null;
  const done = await updatePlatformKv(platform as unknown as AdminStore, PREFIX_CLIENT + clientId, (raw) => {
    const row = parseRow(raw);
    if (row == null || (opts.allow != null && !opts.allow(row))) throw unknown();
    before = row;
    let next: OAuthClient | null;
    try {
      next = decide(row, now);
    } catch (err) {
      if (err instanceof ClientReviewError) throw err;
      // The registration rules refuse the row (written before a newer rule): nothing written.
      throw new ClientReviewError('invalid-row', (err as Error).message, { clientId });
    }
    if (next == null) return { next: raw, result: row };
    return { next: JSON.stringify(next), result: next };
  });
  if (done == null || before == null) throw unknown();
  return { client: done.result, before, changed: done.after !== done.before };
}

/**
 * Approve a client as the caller reviewed it (`digest`: the review digest it
 * was shown, `validationDigest`). A developer's client gets its app review
 * (`validation.app`, entry `validate`); with `approveChanges` (the routes; the
 * CLI's `validate` leaves it to `update --approve`) a registry client under
 * review goes back to active, and a suspended one's unapproved changes are
 * approved (it stays suspended), entry `approve`. Refused when neither
 * applies, without a digest, or when the row's digest is no longer the one
 * given. The registration rules apply to the row written. A submission whose
 * digest is the one approved is cleared (its content is the row's); one that
 * holds other content keeps waiting (`approveSubmission` decides it).
 */
export async function approveClient (platform: PlatformDB, clientId: string,
  opts: ReviewOptions & { digest: string | null | undefined; approveChanges?: boolean }): Promise<ReviewOutcome> {
  return reviewRow(platform, clientId, opts, (row, now) => {
    const approves = opts.approveChanges !== false && holdsChanges(row);
    if (row.origin !== 'developer' && !approves) throw new ClientReviewError('not-applicable', originMessage(row), { clientId });
    if (typeof opts.digest !== 'string' || opts.digest.length === 0) {
      throw new ClientReviewError('digest-required', 'the review digest of the client is required', { clientId });
    }
    const current = validationDigest(row);
    if (opts.digest !== current) {
      throw new ClientReviewError('stale-digest', 'the client changed since the review digest given', { clientId, digest: current });
    }
    let next: OAuthClient = { ...row };
    if (row.pending != null && row.pending.digest === current) delete next.pending;
    if (approves) {
      const from = row.status ?? 'active';
      const to: ClientStatus = from === 'suspended' ? 'suspended' : 'active';
      next = withEntry({ ...next, status: to }, { from, to, reason: 'approve' }, opts, now);
    }
    if (row.origin === 'developer') {
      const status = next.status ?? 'active';
      next = withEntry({ ...next, validation: { app: { v: VALIDATION_DIGEST_VERSION, at: now, by: opts.by, digest: current as string } } },
        { from: status, to: status, reason: 'validate' }, opts, now);
    }
    return checkedClientRow(next, now, row);
  });
}

/** Withdraw a developer's client app review (entry `unvalidate`); unchanged when it has none. */
export async function withdrawReview (platform: PlatformDB, clientId: string, opts: ReviewOptions): Promise<ReviewOutcome> {
  return reviewRow(platform, clientId, opts, (row, now) => {
    if (row.origin !== 'developer') throw new ClientReviewError('not-applicable', originMessage(row), { clientId });
    if (row.validation?.app == null) return null;
    const status = row.status ?? 'active';
    const next: OAuthClient = { ...row };
    delete next.validation;
    return checkedClientRow(withEntry(next, { from: status, to: status, reason: 'unvalidate' }, opts, now), now, row);
  });
}

/**
 * Suspend (`suspended`) or resume (`active`) a client (entry `suspend` /
 * `resume`); unchanged when already so. Only the status changes: the row is
 * written as is, without the registration rules (a row registered before a
 * newer rule stays suspendable). Resuming a client under review, or one whose
 * changes made while suspended are not approved, is refused (`needs-approval`).
 */
export async function setClientStatus (platform: PlatformDB, clientId: string,
  opts: ReviewOptions & { status: 'suspended' | 'active' }): Promise<ReviewOutcome> {
  if (opts.status !== 'suspended' && opts.status !== 'active') throw new Error('setClientStatus: status must be suspended or active');
  return reviewRow(platform, clientId, opts, (row, now) => {
    const from = row.status ?? 'active';
    if (opts.status === 'active' && from === 'review') {
      throw new ClientReviewError('needs-approval', 'the client is under review: approve it first', { clientId, status: 'review' });
    }
    if (opts.status === 'active' && from === 'suspended' && row.kind === 'registry') {
      const fields = unapprovedChanges(row);
      if (fields != null) {
        throw new ClientReviewError('needs-approval', 'changes made while the client was suspended are not approved: approve them first',
          { clientId, status: 'suspended', fields });
      }
    }
    if (from === opts.status) return null;
    return withEntry({ ...row, status: opts.status, updatedAt: now }, { from, to: opts.status, reason: opts.status === 'suspended' ? 'suspend' : 'resume' }, opts, now);
  });
}

// --- Submissions (`pending`) --- //

/** A submission as read on the owner's home core, against the live row. */
export type Submission = {
  pending: ClientPending;
  /** The row as approving the submission would leave it (before the review entries). */
  candidate: OAuthClient;
  /** The review digest of the draft read: what an approval sends. */
  digest: string;
  /** Whether the draft read gives the digest submitted (else it changed since: refused at approval). */
  matches: boolean;
  /** Whether the draft event is no longer the version submitted (refused at approval). */
  changedSinceSubmit: boolean;
  /** Whether the row already holds the submitted content (applied at submit: an app without a standing review). */
  applied: boolean;
  /** The reviewed fields the submission changes on the live row. */
  fields: string[];
  /** The audiences of the draft the platform no longer offers to developers' clients (refused at approval). */
  audiencesOutsideBound: string[];
};

/** What a review of a submission checks besides the registration rules. */
export type SubmissionChecks = {
  /** The audiences of a list the platform does not offer to developers' clients (`audiencesOutsideBound`). */
  outsideAudiences?: (audiences: unknown) => string[];
};

/**
 * Whether the draft read is no longer the version submitted: its `modified`
 * differs from the one recorded at submit (`pending.eventModified`); a
 * submission recorded without it compares the event's `modified` (seconds)
 * with `submittedAt` (milliseconds).
 */
function draftChangedSince (pending: ClientPending, draft: DraftEvent): boolean {
  if (typeof pending.eventModified === 'number') return draft.modified !== pending.eventModified;
  return typeof draft.modified === 'number' && Number.isFinite(draft.modified) && draft.modified * 1000 > pending.submittedAt;
}

/** The reviewed fields (the current review version's) that differ between two rows. */
export function changedReviewedFields (before: OAuthClient, after: OAuthClient): string[] {
  const a = before as unknown as Record<string, unknown>;
  const b = after as unknown as Record<string, unknown>;
  return VALIDATION_DIGEST_FIELDS.filter((k) => canonicalJson(vettedValue(a[k])) !== canonicalJson(vettedValue(b[k])));
}

function noSubmission (row: OAuthClient): ClientReviewError {
  if (row.origin !== 'developer') return new ClientReviewError('not-applicable', originMessage(row), { clientId: row.clientId });
  return new ClientReviewError('no-submission', 'has no submission waiting for a reviewer', { clientId: row.clientId });
}

/**
 * The submission of a developer's client, read with its draft event (the
 * event `pending.eventId` of the owner's account, as read on its home core;
 * null when absent). Refused (`submission-gone`) when the event is no longer
 * a draft of the app's own stream (deleted, trashed, moved, retyped), and
 * (`invalid-submission`) when its content no longer passes the registration
 * rules (a row the rules refuse for another reason: `invalid-row`). The
 * digest is computed on the live row, as `submit` computed it. The audiences
 * the platform no longer offers (`checks.outsideAudiences`) are reported.
 */
export function readSubmission (row: OAuthClient, draft: DraftEvent | null, now: number = Date.now(), checks: SubmissionChecks = {}): Submission {
  const pending = row.pending;
  if (row.origin !== 'developer' || pending == null) throw noSubmission(row);
  const clientId = row.clientId;
  if (draft == null || draft.id !== pending.eventId || draft.trashed === true || draft.deleted != null ||
      draft.type !== DRAFT_EVENT_TYPE || !Array.isArray(draft.streamIds) || !draft.streamIds.includes(appStreamId(clientId))) {
    throw new ClientReviewError('submission-gone', 'its submitted draft is no longer a draft of the application\'s stream: ' +
      'the developer submits again (or reject it)', { clientId, eventId: pending.eventId });
  }
  let candidate: { row: OAuthClient; digest: string };
  try {
    candidate = draftCandidate(row, draft.content, now);
  } catch (err) {
    // The stored row itself refused (written before a newer rule), as the acts answer it.
    if (!(err instanceof DeveloperError)) throw new ClientReviewError('invalid-row', (err as Error)?.message ?? String(err), { clientId });
    throw new ClientReviewError('invalid-submission', 'its submitted draft is refused by the registration rules (' + err.message + ')',
      { clientId, problems: err.data.problems ?? [err.message] });
  }
  return {
    pending,
    candidate: candidate.row,
    digest: candidate.digest,
    matches: candidate.digest === pending.digest,
    changedSinceSubmit: draftChangedSince(pending, draft),
    applied: validationDigest(row) === pending.digest,
    fields: changedReviewedFields(row, candidate.row),
    audiencesOutsideBound: checks.outsideAudiences?.(candidate.row.allowedAudiences) ?? [],
  };
}

/**
 * Approve the submission of a developer's client (on the owner's home core):
 * `digest` is the one the reviewer was shown, which must be the submitted one
 * (`pending.digest`: a newer submission is refused as stale), and the draft
 * read must still give it, the event version submitted
 * (`submission-changed`), and its audiences must still be offered by the
 * platform (`checks.outsideAudiences`, else `invalid-submission`). The row
 * then takes the draft's content (through
 * the registration rules, never the secret, owner, origin, kind nor regions),
 * held changes are approved as `approveClient` does, the app review is
 * recorded on the content approved, and `pending` cleared. Entries `approve`
 * (held changes) and `validate` (with the reviewed fields changed).
 */
export async function approveSubmission (platform: PlatformDB, clientId: string,
  opts: ReviewOptions & SubmissionChecks & { digest: string | null | undefined; draft: DraftEvent | null }): Promise<ReviewOutcome> {
  return reviewRow(platform, clientId, opts, (row, now) => {
    if (row.origin !== 'developer' || row.pending == null) throw noSubmission(row);
    if (typeof opts.digest !== 'string' || opts.digest.length === 0) {
      throw new ClientReviewError('digest-required', 'the digest of the submission is required', { clientId });
    }
    if (opts.digest !== row.pending.digest) {
      throw new ClientReviewError('stale-digest', 'the submission changed since the digest given (submitted again, or withdrawn)', { clientId });
    }
    const submission = readSubmission(row, opts.draft, now, opts);
    if (!submission.matches || submission.changedSinceSubmit) {
      throw new ClientReviewError('submission-changed', 'its submitted draft was changed after the submission: the developer submits again (or reject it)',
        { clientId, eventId: row.pending.eventId });
    }
    if (submission.audiencesOutsideBound.length > 0) {
      throw new ClientReviewError('invalid-submission', 'its submitted draft lists audiences the platform no longer offers to developers\' clients (' +
        submission.audiencesOutsideBound.join(', ') + '): reject it', { clientId, audiences: submission.audiencesOutsideBound });
    }
    let next: OAuthClient = { ...submission.candidate };
    delete next.pending;
    if (holdsChanges(row)) {
      const from = row.status ?? 'active';
      const to: ClientStatus = from === 'suspended' ? 'suspended' : 'active';
      next = withEntry({ ...next, status: to }, { from, to, reason: 'approve' }, opts, now);
    }
    const digest = validationDigest(next) as string;
    const status = next.status ?? 'active';
    next = withEntry({ ...next, validation: { app: { v: VALIDATION_DIGEST_VERSION, at: now, by: opts.by, digest } }, updatedAt: now },
      { from: status, to: status, reason: 'validate', ...(submission.fields.length > 0 ? { fields: submission.fields } : {}) }, opts, now);
    return checkedClientRow(next, now, row);
  });
}

/**
 * Reject the submission of a developer's client: `pending` cleared (entry
 * `reject`, with the reviewer's reason as its note), the row otherwise
 * untouched. `digest`: the submission the reviewer saw (`pending.digest`; a
 * newer one is refused as stale). Content already applied at submit (an app
 * without a standing review) stays, as with a withdraw: suspending the client
 * is the act that stops it. Needs the row only (any core).
 */
export async function rejectSubmission (platform: PlatformDB, clientId: string,
  opts: ReviewOptions & { digest: string | null | undefined }): Promise<ReviewOutcome> {
  return reviewRow(platform, clientId, opts, (row, now) => {
    if (row.origin !== 'developer' || row.pending == null) throw noSubmission(row);
    if (typeof opts.digest !== 'string' || opts.digest.length === 0) {
      throw new ClientReviewError('digest-required', 'the digest of the submission is required', { clientId });
    }
    if (opts.digest !== row.pending.digest) {
      throw new ClientReviewError('stale-digest', 'the submission changed since the digest given (submitted again, or withdrawn)', { clientId });
    }
    const next: OAuthClient = { ...row, updatedAt: now };
    delete next.pending;
    const status = row.status ?? 'active';
    return withEntry(next, { from: status, to: status, reason: 'reject' }, opts, now);
  });
}
