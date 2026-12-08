/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { randomBytes } from 'node:crypto';
import type { APIError as APIErrorT } from './APIError.ts';
import { APIError } from './APIError.ts';
import { ErrorIds } from './ErrorIds.ts';
import { ErrorMessages } from './ErrorMessages.ts';
import { isCapacityRefusal } from 'utils/src/concurrencyLimit.ts';
import { isPlatformNoAnswer } from 'storages/interfaces/platformStorage/noAnswer.ts';

/** Seconds a client waits before retrying a platform read that got no answer (a leader change). */
const PLATFORM_NO_ANSWER_RETRY_AFTER_SECONDS = 2;
const PLATFORM_NO_ANSWER_MESSAGE = 'The platform database did not answer (a leader change is likely in progress). Retry shortly.';
export { PLATFORM_NO_ANSWER_RETRY_AFTER_SECONDS, PLATFORM_NO_ANSWER_MESSAGE };

/** PostgreSQL's SQLSTATE for a statement cancelled (here: by statement_timeout). */
const STATEMENT_CANCELLED_CODE = '57014';
const STATEMENT_CANCELLED_MESSAGE = 'The operation ran longer than this server allows and was stopped. ' +
  'Narrow the request (time range, streams, limit) or retry later.';

/** A database statement stopped by the server's time limit. */
function isStatementCancelled (err: unknown): err is Error & { code: string; statementText?: string } {
  return err instanceof Error && (err as { code?: unknown }).code === STATEMENT_CANCELLED_CODE;
}
export { isStatementCancelled };

/**
 * A storage refusal of a write or open for an account this core no longer
 * holds (erased while the request ran): PostgreSQL's refusal of a row for a
 * user id the users index lacks (SQLSTATE PU001), or the per-user files'
 * refusal of an erased account (USER_ERASED). Possibly wrapped.
 */
function isAccountGoneRefusal (err: unknown): boolean {
  return accountGoneRefusalOf(err) != null;
}

/** The refusal itself (see `isAccountGoneRefusal`) in `err`'s chain, if any. */
function accountGoneRefusalOf (err: unknown): { code: string; message?: string; table?: unknown } | null {
  for (let e = err, depth = 0; e != null && depth < 5; depth++) {
    const x = e as { code?: unknown; message?: string; table?: unknown; innerError?: unknown; cause?: unknown };
    if (x.code === 'PU001' || x.code === 'USER_ERASED') return x as { code: string; message?: string; table?: unknown };
    e = x.innerError ?? x.cause;
  }
  return null;
}
export { isAccountGoneRefusal, accountGoneRefusalOf };

/**
 * The mark copies of `@pryv/datastore` after 1.1.0 set on their errors: a
 * registered symbol, so that copies loaded from different paths agree.
 */
const DATA_STORE_ERROR_BRAND = Symbol.for('@pryv/datastore:error');

type DataStoreErrorLike = Error & { id: string; data?: unknown; innerError?: unknown };

/**
 * An error a data store built with its own copy of `@pryv/datastore` threw.
 * The core's copy makes API errors (its factories are replaced by these
 * ones), another copy makes its own error class, recognised by its mark, or
 * by its name for a copy older than the mark.
 */
function isDataStoreError (err: unknown): err is DataStoreErrorLike {
  if (!(err instanceof Error) || err instanceof APIError) return false;
  if (typeof (err as { id?: unknown }).id !== 'string') return false;
  return (err as unknown as Record<symbol, unknown>)[DATA_STORE_ERROR_BRAND] === true || err.name === 'PryvDataStoreError';
}

/**
 * The API error the core's copy of `@pryv/datastore` would have made for the
 * same call, or null for an unexpected error or an id the package does not
 * define (answered as any other error).
 */
function fromDataStoreError (err: DataStoreErrorLike): APIErrorT | null {
  const data = (err.data != null && typeof err.data === 'object') ? err.data as Record<string, unknown> : {};
  const inner = err.innerError instanceof Error ? err.innerError : undefined;
  // Copies older than the mark never set the message: the id says what it is.
  const message = err.message || err.id;
  switch (err.id) {
    case ErrorIds.UnknownResource:
      return factory.unknownResource(data.resourceType as string | undefined, data.id as string | undefined, inner);
    case ErrorIds.ItemAlreadyExists:
      return factory.itemAlreadyExists(data.resourceType as string, (data.conflictingKeys ?? {}) as Record<string, unknown>, inner);
    case ErrorIds.InvalidItemId:
      return factory.invalidItemId(message);
    case ErrorIds.InvalidRequestStructure:
      return factory.invalidRequestStructure(message, err.data, inner);
    case ErrorIds.UnsupportedOperation:
      return factory.unsupportedOperation(message);
    default:
      return null;
  }
}

/**
 * The full factory contract: one entry per error producer below.
 * Keeping the interface next to the assignments means a signature change
 * in either place is a compile error.
 */
interface ErrorFactory {
  unsupportedOperation: (message: string) => APIErrorT;
  apiUnavailable: (message: string) => APIErrorT;
  clientClosedRequest: () => APIErrorT;
  corruptedData: (message: string, innerError?: Error) => APIErrorT;
  forbidden: (message?: string, data?: unknown) => APIErrorT;
  invalidAccessToken: (message: string, status?: number) => APIErrorT;
  invalidCredentials: (message?: string) => APIErrorT;
  invalidEventType: (type: string) => APIErrorT;
  invalidItemId: (message?: string) => APIErrorT;
  invalidMethod: (methodId: string) => APIErrorT;
  invalidOperation: (message: string, data?: unknown, innerError?: Error) => APIErrorT;
  invalidParametersFormat: (message: string, data?: unknown, innerError?: Error) => APIErrorT;
  invalidRequestStructure: (message: string, data?: unknown, innerError?: Error) => APIErrorT;
  itemAlreadyExists: (resourceType: string, conflictingKeys: Record<string, unknown>, innerError?: Error) => APIErrorT;
  staleResource: (resourceType: string, data?: Record<string, unknown>) => APIErrorT;
  missingHeader: (headerName: string, status?: number) => APIErrorT;
  tooManyResults: (limit: number) => APIErrorT;
  tooManyRequests: (message: string, retryAfterSeconds?: number) => APIErrorT;
  tooManyAttempts: (retryAfterSeconds?: number, options?: { message?: string; data?: unknown }) => APIErrorT;
  invalidStepUp: (message?: string) => APIErrorT;
  mfaMethodInactive: (method: string) => APIErrorT;
  payloadTooLarge: (message: string, data?: unknown) => APIErrorT;
  quotaExceeded: (quota: 'events' | 'attachmentBytes' | 'accesses', limit: number) => APIErrorT;
  unexpectedError: (sourceError: unknown, message?: string) => APIErrorT;
  unknownReferencedResource: (resourceType: string, paramKey: string, value: string | string[], innerError?: Error) => APIErrorT;
  unknownResource: (resourceType?: string, id?: string, innerError?: Error) => APIErrorT;
  unsupportedContentType: (contentType: string) => APIErrorT;
  goneResource: () => APIErrorT;
  unavailableMethod: (message?: string) => APIErrorT;
  InvalidInvitationToken: () => APIErrorT;
  externalIdAlreadyClaimed: (namespace: string, reason: 'value-taken' | 'namespace-taken') => APIErrorT;
  externalIdNamespaceInUse: (namespace: string) => APIErrorT;
  autoDeletionDelegateRefused: () => APIErrorT;
  autoDeletionPasswordRequired: () => APIErrorT;
  autoDeletionWrongPassword: () => APIErrorT;
  autoDeletionOutOfBounds: (message: string, data: Record<string, unknown>) => APIErrorT;
  autoDeletionOptOutNotAllowed: () => APIErrorT;
  autoDeletionOverrideNotAllowed: (reason: 'user-override-disabled' | 'inactivity-unavailable') => APIErrorT;
  autoDeletionActionNotAllowed: (action: string, available: string[]) => APIErrorT;
  autoDeletionNoEmail: (reason: 'no-email' | 'mail-not-configured') => APIErrorT;
  autoDeletionTransferInvalidLink: () => APIErrorT;
  autoDeletionTransferExpired: () => APIErrorT;
  autoDeletionTransferClaimed: () => APIErrorT;
  autoDeletionTransferInvalid: (message: string, data: Record<string, unknown>) => APIErrorT;
}

/**
 * Helper "factory" methods for API errors (see error ids).
 * Populated by the assignments below: the cast is resolved by the time
 * the module finishes evaluating.
 */
const factory: ErrorFactory = {} as ErrorFactory;
export { factory };
export type { ErrorFactory };

factory.unsupportedOperation = (message: string) => {
  return new APIError(ErrorIds.UnsupportedOperation, message, {
    httpStatus: 501
  });
};

factory.apiUnavailable = (message: string) => {
  return new APIError(ErrorIds.ApiUnavailable, message, {
    httpStatus: 503
  });
};

// 499 is the conventional "client closed request" status (no response is
// sent with it): it counts as a client-side outcome, not a server fault.
factory.clientClosedRequest = () => {
  return new APIError(ErrorIds.ClientClosedRequest, 'The client closed the connection before the response was complete.', {
    httpStatus: 499
  });
};

factory.corruptedData = function (message: string, innerError?: Error) {
  return new APIError(ErrorIds.CorruptedData, message, {
    httpStatus: 422,
    innerError
  });
};

factory.forbidden = function (message?: string, data?: unknown) {
  if (message == null) {
    message =
            "The given token's access permissions do not allow this operation.";
  }
  return new APIError(ErrorIds.Forbidden, message, {
    httpStatus: 403,
    data
  });
};

factory.invalidAccessToken = function (message: string, status?: number) {
  return new APIError(ErrorIds.InvalidAccessToken, message, {
    httpStatus: status || 401
  });
};

factory.invalidCredentials = function (message?: string) {
  return new APIError(ErrorIds.InvalidCredentials, message || 'The given username/password pair is invalid.', {
    httpStatus: 401
  });
};

factory.invalidEventType = function (type: string) {
  return new APIError(ErrorIds.InvalidEventType, "Event type '" +
        type +
        "' not allowed " +
        'for High-Frequency Series. Please use a predefined simple type', { data: { type }, httpStatus: 400 });
};

factory.invalidItemId = function (message?: string) {
  return new APIError(ErrorIds.InvalidItemId, message || '', {
    httpStatus: 400
  });
};

factory.invalidMethod = function (methodId: string) {
  return new APIError(ErrorIds.InvalidMethod, 'Invalid method id "' + methodId + '"', { httpStatus: 404 });
};

factory.invalidOperation = function (message: string, data?: unknown, innerError?: Error) {
  return new APIError(ErrorIds.InvalidOperation, message, {
    httpStatus: 400,
    data,
    innerError
  });
};

factory.invalidParametersFormat = function (message: string, data?: unknown, innerError?: Error) {
  return new APIError(ErrorIds.InvalidParametersFormat, message, {
    httpStatus: 400,
    data,
    innerError
  });
};

factory.invalidRequestStructure = function (message: string, data?: unknown, innerError?: Error) {
  return new APIError(ErrorIds.InvalidRequestStructure, message, {
    httpStatus: 400,
    data,
    innerError
  });
};

factory.itemAlreadyExists = function (resourceType: string, conflictingKeys: Record<string, unknown>, innerError?: Error) {
  resourceType = resourceType || 'resource';
  const keysDescription = Object.keys(conflictingKeys)
    .map(function (k) {
      return k + ' "' + conflictingKeys[k] + '"';
    })
    .join(', ');
  const message = functionGetRightArticle(resourceType) +
        resourceType +
        ' with ' +
        keysDescription +
        ' already exists';
  return new APIError(ErrorIds.ItemAlreadyExists, message, {
    httpStatus: 409,
    innerError: innerError || null,
    data: conflictingKeys
  });
};

factory.staleResource = function (resourceType: string, data?: Record<string, unknown>) {
  resourceType = resourceType || 'resource';
  const message = 'Stale ' + resourceType + ' reference — refetch and retry with the current head id.';
  return new APIError(ErrorIds.StaleResource, message, {
    httpStatus: 409,
    data: data || {}
  });
};

factory.missingHeader = function (headerName: string, status?: number) {
  return new APIError(ErrorIds.MissingHeader, 'Missing expected header "' + headerName + '"', {
    httpStatus: status || 400
  });
};

factory.tooManyResults = function (limit: number) {
  return new APIError(ErrorIds.TooManyResults, 'Your request gave too many results (the limit is ' +
        limit +
        '. Directly calling ' +
        'the API method (i.e. not batching calls), narrowing request scope or paging can help.', { data: { limit }, httpStatus: 413 });
};

/**
 * A ceiling on work in progress or on a request rate refused the call before
 * it ran (calls or connections of an account or access, audit summaries, mails
 * sent, requests from one address, a few administration flows): retry later.
 * Always 429 with `Retry-After` and `data.retryAfterSeconds` (1 by default).
 */
factory.tooManyRequests = function (message: string, retryAfterSeconds = 1) {
  const err = new APIError(ErrorIds.TooManyRequests, message,
    { httpStatus: 429, data: { retryAfterSeconds } });
  err.httpHeaders = { 'Retry-After': String(retryAfterSeconds) };
  return err;
};

/**
 * An attempt limiter tripped (per account, address, membership or code: failed
 * logins and codes, code and mail requests, lookups). Carries no count and no
 * ceiling so a caller learns nothing about how close it got; `Retry-After`
 * (seconds, rounded up) is set when a positive wait is known, so a legitimate
 * client can back off.
 */
factory.tooManyAttempts = function (retryAfterSeconds?: number, options?: { message?: string; data?: unknown }) {
  // The MFA wording is the default for back-compatibility; other throttled
  // flows (the registration email challenge) pass their own.
  const err = new APIError(ErrorIds.TooManyAttempts,
    options?.message ?? 'Too many failed MFA attempts for this account. Please try again later.',
    { httpStatus: 429, data: options?.data });
  if (retryAfterSeconds != null && retryAfterSeconds > 0) {
    err.httpHeaders = { 'Retry-After': String(Math.ceil(retryAfterSeconds)) };
  }
  return err;
};

/**
 * The step-up given for a sensitive operation (account password, or a code of
 * the current second factor) does not match. One answer for both kinds, so a
 * caller cannot tell which of the two it got wrong.
 */
factory.invalidStepUp = function (message?: string) {
  return new APIError(ErrorIds.InvalidStepUp,
    message ?? 'The given password or MFA code does not match; the operation was not performed.',
    { httpStatus: 403 });
};

/**
 * The account's second factor uses a method that is not enabled on this
 * server: the login is refused rather than completed with the password only.
 */
factory.mfaMethodInactive = function (method: string) {
  return new APIError(ErrorIds.MfaMethodInactive,
    `This account's second factor (${method}) is not enabled on this server; contact the platform operator.`,
    { httpStatus: 403 });
};

factory.payloadTooLarge = function (message: string, data?: unknown) {
  return new APIError(ErrorIds.PayloadTooLarge, message, {
    httpStatus: 413,
    data
  });
};

const QUOTA_TEXTS = Object.freeze({
  events: (limit: number) => `${limit} events. Delete events`,
  attachmentBytes: (limit: number) => `${limit} bytes of attached files. Delete attachments`,
  accesses: (limit: number) => `${limit} accesses. Delete accesses`
});

/**
 * The account reached a quota. No figure of what it holds: the caller may be
 * the holder of a shared token.
 */
factory.quotaExceeded = function (quota: keyof typeof QUOTA_TEXTS, limit: number) {
  return new APIError(ErrorIds.QuotaExceeded, `This account reached its quota of ${QUOTA_TEXTS[quota](limit)}, or ask the platform operator.`, {
    httpStatus: 403,
    data: { quota, limit }
  });
};

factory.unexpectedError = function (sourceError: unknown, message?: string) {
  // A data store's error made with another copy of `@pryv/datastore` than the
  // core's: the answer its id stands for, as with the core's copy.
  if (isDataStoreError(sourceError)) {
    const fromStore = fromDataStoreError(sourceError);
    if (fromStore != null) return fromStore;
  }
  // A database statement stopped by the server's time limit (PostgreSQL
  // SQLSTATE 57014): a limit doing its job, not a fault. It was rolled back,
  // so a retry is correct; no delay is known, so no Retry-After.
  if (isStatementCancelled(sourceError)) {
    return new APIError(ErrorIds.ApiUnavailable, STATEMENT_CANCELLED_MESSAGE,
      { httpStatus: 503, innerError: sourceError });
  }
  // Already mapped below (a data store wraps its errors before they reach a
  // method, which may wrap again): keep the answer as it is.
  if (sourceError instanceof APIError && isStatementCancelled(sourceError.innerError)) {
    return sourceError;
  }
  // A platform statement that got no answer, also after the engine's own
  // wait for a read (a leader change, the platform database unreachable). A
  // read decided nothing: a retry is correct. A write may have been applied:
  // the caller's own compensation (release, roll-back) applies, and a retry
  // may then find it done.
  if (sourceError instanceof APIError && sourceError.id === ErrorIds.ApiUnavailable &&
      isPlatformNoAnswer(sourceError.innerError)) {
    return sourceError;
  }
  if (isPlatformNoAnswer(sourceError)) {
    const err = new APIError(ErrorIds.ApiUnavailable, PLATFORM_NO_ANSWER_MESSAGE,
      { httpStatus: 503, innerError: sourceError as Error });
    err.httpHeaders = { 'Retry-After': String(PLATFORM_NO_ANSWER_RETRY_AFTER_SECONDS) };
    return err;
  }
  // The account was erased while the request ran: the storage refused to
  // write (or open) for it. As for any request naming an unknown account.
  if (isAccountGoneRefusal(sourceError)) {
    if (sourceError instanceof APIError && sourceError.id === ErrorIds.UnknownResource) return sourceError;
    return new APIError(ErrorIds.UnknownResource, 'Unknown user', { httpStatus: 404, innerError: sourceError as Error });
  }
  // A work refused for a per-process capacity ceiling (the password-check
  // slots) never ran: the caller retries later, guided by Retry-After.
  if (isCapacityRefusal(sourceError)) {
    const err = new APIError(ErrorIds.TooManyRequests, sourceError.message,
      { httpStatus: 429, data: { retryAfterSeconds: sourceError.retryAfterSeconds } });
    err.httpHeaders = { 'Retry-After': String(sourceError.retryAfterSeconds) };
    return err;
  }
  // If a message was given: display it.
  if (message != null) { return produceError(message); }
  // Sometimes people throw strings
  if (typeof sourceError === 'string') { return produceError(sourceError); }
  // An Error: its message (file paths, driver or database text) is not for the
  // client, nor for the audit trail the user can read. The public text carries
  // a short reference instead; the source error stays as `innerError`, which
  // `errorHandling.logError` writes (stack included) on the same log line as
  // that reference.
  const error = sourceError;
  if (error != null && error instanceof Error) {
    const ref = randomBytes(4).toString('hex');
    return new APIError(ErrorIds.UnexpectedError, `${ErrorMessages[ErrorIds.UnexpectedError]} (ref ${ref})`,
      { httpStatus: 500, innerError: error });
  }
  // Give up:
  return produceError('(no message given)');
  function produceError (msg: string) {
    const text = `${ErrorMessages[ErrorIds.UnexpectedError]}: ${msg}`;
    return new APIError(ErrorIds.UnexpectedError, text, { httpStatus: 500 });
  }
};

factory.unknownReferencedResource = function (resourceType: string, paramKey: string, value: string | string[], innerError?: Error) {
  const joinedVals = typeof value === 'string' ? value : value.join('", "');
  const resourceTypeText = resourceType || 'resource(s)';
  const message = `Unknown referenced ${resourceTypeText} "${joinedVals}"`;
  const data: Record<string, unknown> = {};
  data[paramKey] = value;
  return new APIError(ErrorIds.UnknownReferencedResource, message, {
    httpStatus: 400,
    data,
    innerError
  });
};

factory.unknownResource = function (resourceType?: string, id?: string, innerError?: Error) {
  const message = 'Unknown ' +
        (resourceType || 'resource') +
        (id ? ' "' + id + '"' : '');
  return new APIError(ErrorIds.UnknownResource, message, {
    httpStatus: 404,
    innerError
  });
};

factory.unsupportedContentType = function (contentType: string) {
  return new APIError(ErrorIds.UnsupportedContentType, `If you think we should, please help us and report an issue! (You used ${contentType})`, { httpStatus: 415 });
};

factory.goneResource = function () {
  return new APIError(ErrorIds.Gone, 'API method gone, please stop using it.', {
    httpStatus: 410
  });
};

factory.unavailableMethod = function (message?: string) {
  // The caller's message reaches the wire: a method can be unavailable for
  // reasons that have nothing to do with licensing (an operator turning an
  // optional feature off, say), and answering with the licence text sends the
  // reader chasing the wrong thing.
  return new APIError(ErrorIds.unavailableMethod, message ??
    'API method unavailable in current version. This method is only available in the commercial license.', {
    httpStatus: 451
  });
};

/**
 * An invalid registration invitation token (400, `data.param`). No caller uses
 * it: registration answers an invalid token as invalid-operation with the
 * same text.
 **/
factory.InvalidInvitationToken = () => {
  const opts = {
    httpStatus: 400,
    data: { param: 'invitationToken' }
  };
  return new APIError(ErrorIds.InvalidInvitationToken, ErrorMessages[ErrorIds.InvalidInvitationToken], opts);
};

/**
 * The message and data name the namespace only: neither the value, nor the
 * account or the core holding it.
 */
factory.externalIdAlreadyClaimed = function (namespace: string, reason: 'value-taken' | 'namespace-taken') {
  const message = reason === 'namespace-taken'
    ? `This account already holds an id in namespace "${namespace}"; use replace to change it.`
    : `This id of namespace "${namespace}" is already linked to another account.`;
  return new APIError(ErrorIds.ExternalIdAlreadyClaimed, message, {
    httpStatus: 409,
    data: { namespace, reason }
  });
};

factory.externalIdNamespaceInUse = function (namespace: string) {
  return new APIError(ErrorIds.ExternalIdNamespaceInUse,
    `Namespace "${namespace}" still has linked ids; delete it with force=true to remove the namespace anyway.`, {
      httpStatus: 409,
      data: { namespace }
    });
};

factory.autoDeletionDelegateRefused = function () {
  return new APIError(ErrorIds.AutoDeletionDelegateRefused,
    'The auto-deletion of an account can only be set with its own login; a delegated session cannot set it.',
    { httpStatus: 403 });
};

factory.autoDeletionPasswordRequired = function () {
  return new APIError(ErrorIds.AutoDeletionPasswordRequired,
    'This change schedules the deletion of the account or brings it nearer: send the account password in "password".',
    { httpStatus: 403 });
};

factory.autoDeletionWrongPassword = function () {
  return new APIError(ErrorIds.AutoDeletionWrongPassword,
    'The given password does not match; the auto-deletion setting was not changed.',
    { httpStatus: 403 });
};

factory.autoDeletionOutOfBounds = function (message: string, data: Record<string, unknown>) {
  return new APIError(ErrorIds.AutoDeletionOutOfBounds, message, { httpStatus: 400, data });
};

factory.autoDeletionOptOutNotAllowed = function () {
  return new APIError(ErrorIds.AutoDeletionOptOutNotAllowed,
    'This platform deletes accounts unused for a while and does not allow opting out.',
    { httpStatus: 403 });
};

factory.autoDeletionOverrideNotAllowed = function (reason: 'user-override-disabled' | 'inactivity-unavailable') {
  const message = reason === 'inactivity-unavailable'
    ? 'This platform does not record account use, so a deletion after a period without use cannot be set.'
    : 'This platform does not allow choosing when an account is deleted.';
  return new APIError(ErrorIds.AutoDeletionOverrideNotAllowed, message, { httpStatus: 403, data: { reason } });
};

factory.autoDeletionActionNotAllowed = function (action: string, available: string[]) {
  return new APIError(ErrorIds.AutoDeletionActionNotAllowed,
    `The auto-deletion action "${action}" is not available on this platform.`,
    { httpStatus: 403, data: { action, available } });
};

factory.autoDeletionNoEmail = function (reason: 'no-email' | 'mail-not-configured') {
  const why = reason === 'no-email' ? 'the account has no email address' : 'this platform cannot send mail';
  return new APIError(ErrorIds.AutoDeletionNoEmail,
    `No reminder can be sent before the deletion (${why}): send "acknowledgeNoReminders": true to set it anyway.`,
    { httpStatus: 400, data: { reason } });
};

factory.autoDeletionTransferInvalidLink = function () {
  return new APIError(ErrorIds.AutoDeletionTransferInvalidLink,
    'This link is not valid: it may have been replaced by a newer one, or the transfer was cancelled.',
    { httpStatus: 403 });
};

factory.autoDeletionTransferExpired = function () {
  return new APIError(ErrorIds.AutoDeletionTransferExpired,
    'The period to claim this account has ended.',
    { httpStatus: 410 });
};

factory.autoDeletionTransferClaimed = function () {
  return new APIError(ErrorIds.AutoDeletionTransferClaimed,
    'This account was already claimed by another account.',
    { httpStatus: 409 });
};

factory.autoDeletionTransferInvalid = function (message: string, data: Record<string, unknown>) {
  return new APIError(ErrorIds.AutoDeletionTransferInvalid, message, { httpStatus: 400, data });
};

/**
 * Get the right article for the noun
 */
function functionGetRightArticle (noun: string): string {
  return ['a', 'e', 'i', 'o', 'u'].includes(noun[0].toLowerCase())
    ? 'An '
    : 'A ';
}
