/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * JSON Schema specification of methods data for user information.
 */

const Action = require('./Action.ts');
const helpers = require('./helpers.ts');
const user = require('./user.ts').default(Action.READ);

// One entry per email in the account's `:_emails:` container (the primary
// included). The legacy scalar `email` (in accountDetails below) stays
// authoritative for the primary; this array is the parallel multi-email record.
const emailEntry = helpers.object({
  value: helpers.email,
  primary: helpers.boolean(),
  status: helpers.string({ enum: ['pending', 'verified'] }),
  verifiedAt: helpers.number({ nullable: true }),
  // Explicit provenance. `null` is grandfathered pre-provenance data (read-only);
  // only 'email-link' / 'email-code' / 'operator' count as proved ownership
  // (the source of truth is PROVED_METHODS in business/src/emails/constants.ts).
  verificationMethod: helpers.string({ nullable: true, enum: ['email-link', 'email-code', 'operator', 'registration', 'legacy', null] }),
  // Until when (seconds) a new verification mail for the address is refused
  // (the resend cooldown); null when none is running. Computed at read time.
  verificationCooldownUntil: helpers.number({ nullable: true })
}, {
  required: ['value', 'primary', 'status', 'verifiedAt', 'verificationMethod', 'verificationCooldownUntil'],
  additionalProperties: false
});

// One quota set on the platform: its limit, and what the account holds (counted
// up to one above the limit).
const quota = helpers.object({
  limit: helpers.number(),
  used: helpers.number()
}, {
  required: ['limit', 'used'],
  additionalProperties: false
});

const accountDetails = helpers.object({
  username: user.properties.username,
  email: user.properties.email,
  language: user.properties.language,
  storageUsed: user.properties.storageUsed,
  emails: helpers.array(emailEntry),
  // Present only when at least one account quota is set (limits.account).
  quotas: helpers.object({
    events: quota,
    attachmentBytes: quota,
    accesses: quota
  }, {
    additionalProperties: false
  })
}, {
  required: ['username', 'email', 'storageUsed', 'language'],
  additionalProperties: false
});

const __ex_get = {
  params: helpers.object({}),
  result: helpers.object({
    account: accountDetails
  }, {
    required: ['account']
  })
};
export { __ex_get as get };
const __ex_update = {
  params: helpers.object({
    // = body of HTTP requests
    update: helpers.object({
      email: helpers.email,
      language: helpers.language,
      // Multi-email operations, applied in the order add, setPrimary, remove, resend.
      emails: helpers.object({
        // Bounded per request (the hard ceiling on emails per account is 20)
        // so one call cannot fan out an unbounded number of verification mails.
        add: helpers.array(helpers.email, { maxItems: 20 }),
        remove: helpers.array(helpers.email, { maxItems: 20 }),
        setPrimary: helpers.email,
        // Re-send the verification mail for pending addresses (cooldown-gated).
        resend: helpers.array(helpers.email, { maxItems: 20 })
      }, { additionalProperties: false })
    }, { additionalProperties: false })
  }, {
    required: ['update']
  }),
  result: helpers.object({
    account: accountDetails
  }, {
    required: ['account']
  })
};
export { __ex_update as update };
const __ex_changePassword = {
  params: helpers.object({
    oldPassword: helpers.string(),
    newPassword: helpers.string({
      minLength: 6,
      maxLength: 100
    })
  }, {
    required: ['oldPassword', 'newPassword'],
    additionalProperties: false
  }),
  result: helpers.object({}, { additionalProperties: false })
};
export { __ex_changePassword as changePassword };

// External ids. The value is validated (base64url, length) by the service,
// which refuses without echoing it; the schema only bounds the types.
const extIdNamespace = helpers.string({ pattern: '^[a-z0-9][a-z0-9-]{1,62}$' });
const __ex_externalIdsClaim = {
  params: helpers.object({
    namespace: extIdNamespace,
    blindedValue: helpers.string({ maxLength: 100 })
  }, { required: ['namespace', 'blindedValue'] })
};
export { __ex_externalIdsClaim as externalIdsClaim };
const __ex_externalIdsList = {
  params: helpers.object({})
};
export { __ex_externalIdsList as externalIdsList };
const __ex_externalIdsRelease = {
  params: helpers.object({ namespace: extIdNamespace }, { required: ['namespace'] })
};
export { __ex_externalIdsRelease as externalIdsRelease };
// Address aliases: minted by the server (no value in the request), deleted by name.
const addressAliasView = helpers.object({
  alias: helpers.string(),
  apiEndpoint: helpers.string(),
  // The access that holds it (the OAuth grant that adopted it), or null.
  heldBy: helpers.object({
    accessId: helpers.string(),
    clientId: helpers.string()
  }, { required: ['accessId'], additionalProperties: false, nullable: true })
}, { required: ['alias', 'apiEndpoint', 'heldBy'], additionalProperties: false });
const __ex_addressAliasesCreate = {
  params: helpers.object({}, { additionalProperties: false }),
  result: helpers.object({ addressAlias: addressAliasView }, { required: ['addressAlias'], additionalProperties: false })
};
export { __ex_addressAliasesCreate as addressAliasesCreate };
const __ex_addressAliasesList = {
  params: helpers.object({}),
  result: helpers.object({
    addressAliases: helpers.array(addressAliasView),
    addressAliasesLimit: helpers.number()
  }, { required: ['addressAliases', 'addressAliasesLimit'], additionalProperties: false })
};
export { __ex_addressAliasesList as addressAliasesList };
const __ex_addressAliasesDelete = {
  params: helpers.object({ alias: helpers.string({ maxLength: 100 }) }, { required: ['alias'], additionalProperties: false }),
  result: helpers.object({
    addressAliasDeletion: helpers.object({ alias: helpers.string() }, { required: ['alias'], additionalProperties: false }),
    relatedDeletions: helpers.array(helpers.object({ id: helpers.string() }, { required: ['id'] }))
  }, { required: ['addressAliasDeletion', 'relatedDeletions'], additionalProperties: false })
};
export { __ex_addressAliasesDelete as addressAliasesDelete };
const __ex_externalIdCores = {
  params: helpers.object({
    namespace: helpers.string({ maxLength: 100 }),
    blindedValue: helpers.string({ maxLength: 100 })
  }, { required: ['namespace', 'blindedValue'] })
};
export { __ex_externalIdCores as externalIdCores };
const __ex_requestPasswordReset = {
  params: helpers.object({
    appId: helpers.string(),
    origin: helpers.string()
  }, {
    required: ['appId']
  }),
  result: helpers.object({}, { additionalProperties: false })
};
export { __ex_requestPasswordReset as requestPasswordReset };
const __ex_resetPassword = {
  params: helpers.object({
    appId: helpers.string(),
    origin: helpers.string(),
    resetToken: helpers.string(),
    newPassword: helpers.string({
      minLength: 6,
      maxLength: 100
    })
  }, {
    required: ['appId', 'resetToken', 'newPassword']
  }),
  result: helpers.object({}, { additionalProperties: false })
};
export { __ex_resetPassword as resetPassword };
const __ex_verifyEmail = {
  params: helpers.object({
    appId: helpers.string(),
    origin: helpers.string(),
    // The link token, or (16 characters or less) the code of the mail.
    token: helpers.string(),
    // The code printed in the mail; exactly one of token / code (checked by the method).
    code: helpers.string({ maxLength: 32 }),
    // With `code`: the address to verify (else every address awaiting proof is tried).
    email: helpers.email
  }, {
    required: ['appId']
  }),
  result: helpers.object({
    email: helpers.email,
    // Set when the proved address became the account's primary email (it had none).
    primary: helpers.boolean()
  }, {
    required: ['email'],
    additionalProperties: false
  })
};
export { __ex_verifyEmail as verifyEmail };
const __ex_changeUsername = {
  params: helpers.object({
    newUsername: user.properties.username
  }, {
    required: ['newUsername'],
    additionalProperties: false
  }),
  result: helpers.object({
    account: accountDetails,
    usernameChangesRemaining: helpers.number(),
    // Steps that did not complete; the change stands. Empty when none.
    warnings: helpers.array(helpers.object({
      step: helpers.string({ enum: ['access-index', 'hf-series', 'webhooks', 'oauth-testers'] }),
      message: helpers.string()
    }, { required: ['step', 'message'], additionalProperties: false }))
  }, {
    required: ['account', 'usernameChangesRemaining', 'warnings']
  })
};
export { __ex_changeUsername as changeUsername };
const __ex_usernameChanges = {
  params: helpers.object({}),
  result: helpers.object({
    usernameChangesRemaining: helpers.number(),
    usernameChangesLimit: helpers.number(),
    usernameChangesUsed: helpers.number()
  }, {
    required: ['usernameChangesRemaining', 'usernameChangesLimit', 'usernameChangesUsed']
  })
};
export { __ex_usernameChanges as usernameChanges };
