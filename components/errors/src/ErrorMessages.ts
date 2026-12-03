/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { ErrorIds } from './ErrorIds.ts';
import { USERNAME_MIN_LENGTH, USERNAME_MAX_LENGTH } from 'api-server/src/schema/helpers.ts';
/**
 * Identifier constants for API errors' messages.
 */
const ErrorMessages = {
  /**
   * Invitation token validation in the service-register
   */
  // ErrorIds.
  [ErrorIds.InvalidInvitationToken]: 'Invalid invitation',
  [ErrorIds.InvalidUsername]: 'Username should have between ' +
        USERNAME_MIN_LENGTH +
        ' and ' +
        USERNAME_MAX_LENGTH +
        ' characters and contain lowercase letters or numbers or dashes',
  [ErrorIds.UsernameRequired]: 'Username is required',
  [ErrorIds.InvalidEmail]: 'Invalid email',
  [ErrorIds.InvalidLanguage]: 'Invalid language',
  [ErrorIds.InvalidAppId]: 'Invalid app Id',
  [ErrorIds.Invalidreferer]: 'Invalid referer',
  [ErrorIds.InvalidInvitationToken]: 'Invalid invitation token',
  [ErrorIds.MissingRequiredField]: 'Missing required field',
  [ErrorIds.DeniedStreamAccess]: 'It is forbidden to access this stream.',
  [ErrorIds.TooHighAccessForSystemStreams]: "Account streams can only be granted at the 'read' or 'none' level: account fields are changed by the account owner only.",
  [ErrorIds.UnknownAccountStream]: "Unknown account stream: no account field with this id is defined on this platform. Built-in account fields use the ':_system:' prefix, platform-defined fields (such as the email, when present) use the ':system:' prefix.",
  [ErrorIds.AccountFieldNameCollision]: "This stream id is the name of an account field, without its prefix: creating it would make an ordinary, empty stream, not give access to the account field. To request the account field, use the prefixed id given in 'accountStreamId'. To use an ordinary stream with this id, create it first with streams.create.",
  [ErrorIds.EmailRequired]: 'Email is required',
  [ErrorIds.PasswordRequired]: 'Password is required',
  [ErrorIds.InvalidPassword]: 'Password should have between 5 and 23 characters',
  [ErrorIds.ForbiddenMultipleAccountStreams]: 'Event cannot be part of multiple account streams.',
  [ErrorIds.ForbiddenAccountEventModification]: 'Forbidden event modification. You are trying to edit or delete a non-editable or active system stream event.',
  [ErrorIds.ForbiddenToChangeAccountStreamId]: 'It is forbidden to modify streamIds of system events.',
  [ErrorIds.ForbiddenToEditNoneditableAccountFields]: 'It is forbidden to edit non-editable acccount fields.',
  [ErrorIds.ForbiddenAccountEmailEvent]: 'The account email cannot be modified through the events API. Use account.update (its email field or emails operations).',
  [ErrorIds.UnexpectedError]: 'Unexpected error',
  [ErrorIds.QuotaExceeded]: 'The account reached one of its quotas.',
  [ErrorIds.NewPasswordFieldIsRequired]: 'newPassword field is required.',
  [ErrorIds.TooManyAttempts]: 'Too many failed MFA attempts for this account. Please try again later.',
  IndexedParameterInvalidFormat: 'Indexed parameters must be numbers or strings if required.'
};
Object.freeze(ErrorMessages);
export { ErrorMessages };
