/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { isSecretName } = require('mail/src/templateSecrets.ts');

/**
 * [MSVC] what a mail template may print follows from the name of a variable
 * (`*_TOKEN`, `*_CODE`, `*_LINK`, `*_SECRET`, `*_KEY` carry a one-time
 * secret): every variable of every sender is either named so, or listed here
 * as carrying none. A new sender, or a new variable, is added on purpose.
 */

const ROOT = path.resolve(import.meta.dirname, '../..');
/** The sources that build the variables of a mail, and their secret ones. */
const SENDERS = {
  'api-server/src/methods/account.ts': ['RESET_LINK', 'RESET_TOKEN'],
  'api-server/src/methods/auth/register.ts': ['CODE'],
  'api-server/src/methods/helpers/verificationMail.ts': ['VERIFY_CODE', 'VERIFY_LINK', 'VERIFY_TOKEN'],
  'api-server/src/methods/helpers/autoDeletion.ts': ['CLAIM_LINK', 'DECLINE_LINK'],
  'api-server/src/methods/helpers/autoDeletionAdminReset.ts': [],
  'api-server/src/methods/helpers/autoDeletionSweep.ts': [],
  'api-server/src/methods/helpers/mfaChange.ts': [],
  'api-server/src/methods/helpers/externalIdRelease.ts': [],
  'api-server/src/methods/helpers/oauthReviewNotice.ts': [],
  'business/src/auth/registration.ts': [],
  'business/src/emails/verifyLink.ts': ['VERIFY_CODE', 'VERIFY_LINK', 'VERIFY_TOKEN']
};
/** Variables that carry no secret. */
const PLAIN = new Set(['USERNAME', 'EMAIL', 'RESET_URL', 'VERIFY_URL', 'ACCOUNT_APP_URL', 'EXPORT_URL', 'CODE_MAX_AGE_MINUTES',
  'DEADLINE', 'DAYS_LEFT', 'TRIGGER', 'SCHEDULED', 'TRIGGER_DATE', 'TRIGGER_INACTIVITY', 'INACTIVITY_DAYS', 'ACTION', 'BY_OPERATOR',
  'OPERATOR_REASON', 'POLICY_OPERATOR', 'BLOCKED_REASON', 'BLOCKED_DELEGATION', 'BLOCKED_SELF_DELETION', 'ACTION_TRANSFER',
  'BENEFICIARY', 'BENEFICIARY_EMAIL', 'BENEFICIARY_NAME', 'FALLBACK_DELETE', 'FALLBACK_KEEP', 'IDENTITY_GIVEN', 'NOTIFY_AT_SETUP',
  'OPERATOR_NAME', 'TO_BENEFICIARY', 'WINDOW_END', 'WINDOW_DAYS', 'CLAIMANT', 'REASON', 'REASON_DECLINED', 'REASON_OWNER_ACTIVITY',
  'REASON_DELEGATE_ACTIVITY', 'REASON_OWNER_CHANGE', 'SUSPENSION', 'GRACE_DAYS', 'ERASE_DATE', 'REACTIVATED', 'DATE_CLEARED', 'FINAL_NOTICE', 'SUSPENDED', 'MFA_CHANGE', 'NAMESPACE_LABEL', 'SERVICE_NAME', 'PUBLISHER', 'APP_NAME',
  'CLIENT_ID', 'ACT', 'STATUS', 'LEVEL', 'DECISION', 'APPLIED']);

function variablesOf (file) {
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$|\bconst [A-Z_]+(?=:)/gm, '');
  return [...new Set([...source.matchAll(/(?<![\w.'])([A-Z][A-Z0-9_]*)\??:(?=\s)/g), ...source.matchAll(/\bsubstitutions\.([A-Z][A-Z0-9_]*)\s*=(?!=)/g)].map((m) => m[1]))].sort();
}

function sourcesOf (dir) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = dir + '/' + entry.name;
    if (entry.isDirectory()) out.push(...sourcesOf(rel));
    else if (entry.name.endsWith('.ts')) out.push(rel);
  }
  return out;
}

describe('[MSVC] the names of the mail variables', () => {
  for (const [file, secrets] of Object.entries(SENDERS)) {
    it(`[MSV1] ${file}: the secret variables are named as such, the others are listed as plain`, () => {
      const vars = variablesOf(file);
      assert.deepStrictEqual(vars.filter(isSecretName), secrets);
      assert.deepStrictEqual(vars.filter((v) => !isSecretName(v) && !PLAIN.has(v)), [], 'name it as a secret, or list it as plain');
    });
  }

  it('[MSV2] no other source sends a mail', () => {
    const senders = ['api-server/src', 'business/src', 'oauth2/src', 'cmc/src'].flatMap(sourcesOf)
      .filter((f) => /\b(sendmail|sendmailMetered|sendAutoDeletionMail)\(|\bdeps\.send \?\? sendmail\b/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))
      .filter((f) => f !== 'api-server/src/methods/helpers/mailing.ts');
    assert.ok(senders.length >= 6, senders.join(', '));
    assert.deepStrictEqual(senders.filter((f) => !(f in SENDERS)), []);
  });
});
