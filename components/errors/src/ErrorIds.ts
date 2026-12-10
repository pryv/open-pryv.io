/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Identifier constants for API errors.
 */
const ErrorIds = {
  ApiUnavailable: 'api-unavailable',
  /**
   * The client closed the connection before a streamed response was complete.
   * Never sent (nobody is left to read it): recorded in the audit trail and the
   * call telemetry only.
   */
  ClientClosedRequest: 'client-closed-request',
  CorruptedData: 'corrupted-data',
  Forbidden: 'forbidden',
  InvalidAccessToken: 'invalid-access-token',
  InvalidCredentials: 'invalid-credentials',
  UnsupportedOperation: 'unsupported-operation',
  /**
   * Used for High-Frequency Series, allowing only known, simple types.
   */
  InvalidEventType: 'invalid-event-type',
  InvalidItemId: 'invalid-item-id',
  /**
   * A method id the API does not know (batch calls and socket.io name the
   * method). Answered with 404.
   */
  InvalidMethod: 'invalid-method',
  InvalidOperation: 'invalid-operation',
  InvalidParametersFormat: 'invalid-parameters-format',
  InvalidRequestStructure: 'invalid-request-structure',
  ItemAlreadyExists: 'item-already-exists',
  /**
   * The caller named a version that is no longer the current one: a stale
   * `<base>:<serial>` access id on `accesses.update` or `accesses.delete`, or
   * a stale review digest or row of the OAuth administration. Refetch + retry.
   */
  StaleResource: 'stale-resource',
  MissingHeader: 'missing-header',
  UnexpectedError: 'unexpected-error',
  UnknownReferencedResource: 'unknown-referenced-resource',
  UnknownResource: 'unknown-resource',
  UnsupportedContentType: 'unsupported-content-type',
  /**
   * Used for Batch calls and Socket.IO events.get result storing
   */
  TooManyResults: 'too-many-results',
  /**
   * An attempt limiter tripped (failed logins or codes, code or mail
   * requests, lookups; per account, address, membership or code); the caller
   * must wait before retrying (see the Retry-After header when present).
   */
  TooManyAttempts: 'too-many-attempts',
  /**
   * A sensitive operation asked for a step-up (the account password or a
   * code of the current second factor) and the one given did not match.
   */
  InvalidStepUp: 'invalid-step-up',
  /**
   * The account is enrolled in a second-factor method that this server does
   * not have enabled, so the login cannot be completed.
   */
  MfaMethodInactive: 'mfa-method-inactive',
  /**
   * A ceiling on work in progress or on a request rate is reached (calls or
   * connections of an account or access, a per-process capacity such as the
   * password-check slots, mails sent, requests from one address), so the
   * request is refused rather than served. Attempt limiters answer
   * TooManyAttempts instead. The caller retries later, guided by the
   * Retry-After header.
   */
  TooManyRequests: 'too-many-requests',
  /**
   * An uploaded attachment (or the multipart JSON part) exceeds the
   * configured size limit (`uploads.maxSizeMb`), or an attached image has too
   * many pixels to be previewed.
   */
  PayloadTooLarge: 'payload-too-large',
  /**
   * The account reached one of its quotas (`limits.account`): nothing can be
   * added until something is deleted. `data.quota` says which one.
   */
  QuotaExceeded: 'quota-exceeded',
  /**
   * The external id is held by another account (`data.reason: 'value-taken'`),
   * or this account already holds another id in that namespace
   * (`data.reason: 'namespace-taken'`). Never says which account holds it.
   */
  ExternalIdAlreadyClaimed: 'external-id-already-claimed',
  /**
   * An external-id namespace still has claimed ids and cannot be deleted
   * without `force`.
   */
  ExternalIdNamespaceInUse: 'external-id-namespace-in-use',
  /**
   * Account auto-deletion: the setting can only be changed with the account's
   * own login, not with an access obtained through account delegation.
   */
  AutoDeletionDelegateRefused: 'auto-deletion-delegate-refused',
  /**
   * Account auto-deletion: the change arms or brings the deletion nearer, so
   * it needs the account password (`password`).
   */
  AutoDeletionPasswordRequired: 'auto-deletion-password-required',
  /** Account auto-deletion: the given password does not match. */
  AutoDeletionWrongPassword: 'auto-deletion-wrong-password',
  /**
   * Account auto-deletion: the period or date is outside what the platform
   * allows (`data.param`, and the bound it broke).
   */
  AutoDeletionOutOfBounds: 'auto-deletion-out-of-bounds',
  /** Account auto-deletion: the platform does not allow "never" while its preset applies. */
  AutoDeletionOptOutNotAllowed: 'auto-deletion-opt-out-not-allowed',
  /**
   * Account auto-deletion: the platform does not let the holder choose a date
   * or a period (`data.reason`: 'user-override-disabled', or
   * 'inactivity-unavailable' when account use is not recorded).
   */
  AutoDeletionOverrideNotAllowed: 'auto-deletion-override-not-allowed',
  /**
   * Account auto-deletion: the action (`data.action`) is not offered on this
   * platform; `data.available` lists those that are.
   */
  AutoDeletionActionNotAllowed: 'auto-deletion-action-not-allowed',
  /**
   * Account auto-deletion: no reminder can be sent to this account
   * (`data.reason`: 'no-email' or 'mail-not-configured'); the setting needs
   * `acknowledgeNoReminders: true`.
   */
  AutoDeletionNoEmail: 'auto-deletion-no-email',
  /**
   * Account transfer: the claim or decline link is not valid (unknown,
   * replaced, or no transfer of this account is open). One answer for all.
   */
  AutoDeletionTransferInvalidLink: 'auto-deletion-transfer-invalid-link',
  /** Account transfer: the claim window has ended. */
  AutoDeletionTransferExpired: 'auto-deletion-transfer-expired',
  /** Account transfer: the transfer was claimed by another account. */
  AutoDeletionTransferClaimed: 'auto-deletion-transfer-claimed',
  /**
   * Account transfer: the transfer settings are not valid (`data.param`), or
   * transfers cannot work on this platform (`data.reason`).
   */
  AutoDeletionTransferInvalid: 'auto-deletion-transfer-invalid',
  /**
   * Account auto-deletion: the account is suspended before its erasure; its
   * holder can sign in and reactivate it (`account.reactivate`). `data.eraseAt`
   * (personal accesses only): when it is erased unless reactivated.
   */
  AccountSuspended: 'account-suspended',
  /**
   * Used for removed API methods
   */
  Gone: 'removed-method',
  /**
   * A method turned off on this platform (a disabled feature); the message
   * says which. Answered with 451.
   */
  unavailableMethod: 'unavailable-method',
  /**
   * Registration validation codes (the `code` of the items of an
   * invalid-parameters-format error) and keys of their texts in ErrorMessages.
   */
  InvalidInvitationToken: 'invitationToken-invalid',
  InvalidUsername: 'username-invalid',
  UsernameRequired: 'username-required',
  InvalidEmail: 'email-invalid',
  InvalidLanguage: 'language-invalid',
  InvalidAppId: 'appid-invalid',
  InvalidPassword: 'password-invalid',
  Invalidreferer: 'referer-invalid',
  /**
   * Keys of the texts of account-stream refusals in ErrorMessages: these
   * refusals are answered as invalid-operation, so these ids are not sent.
   * EmailRequired and PasswordRequired are registration validation codes, as
   * above; MissingRequiredField keys a text only.
   */
  DeniedStreamAccess: 'denied-stream-access',
  TooHighAccessForSystemStreams: 'too-high-access-for-account-stream',
  UnknownAccountStream: 'unknown-account-stream',
  AccountFieldNameCollision: 'account-field-name-collision',
  ForbiddenMultipleAccountStreams: 'forbidden-multiple-account-streams-events',
  EmailRequired: 'email-required',
  PasswordRequired: 'password-required',
  ForbiddenAccountEventModification: 'forbidden-none-editable-account-streams',
  ForbiddenToChangeAccountStreamId: 'forbidden-change-account-streams-id',
  ForbiddenToEditNoneditableAccountFields: 'forbidden-to-edit-noneditable-account-fields',
  ForbiddenAccountEmailEvent: 'forbidden-account-email-event',
  MissingRequiredField: 'missing-required-field',
  NewPasswordFieldIsRequired: 'newPassword-required'
};
Object.freeze(ErrorIds);
export { ErrorIds };
