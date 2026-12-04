/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * What this core's configuration says about its mail templates: which types
 * carry a one-time secret (their template is written by an owner only), the
 * hosts such a template may link to, and the shipped name of a renamed type.
 */

type ConfigReader = { get: (key: string) => unknown };

/** `services.email.<key>` naming a template, and the name it has in the shipped set. */
const SENSITIVE_TEMPLATES: Readonly<Record<string, string>> = Object.freeze({
  resetPasswordTemplate: 'reset-password',
  verifyEmailTemplate: 'verify-email',
  welcomeTemplate: 'welcome-email',
  emailChallengeTemplate: 'email-challenge',
  // The only two transfer mails given the claim / decline links.
  accountTransferNamedTemplate: 'account-transfer-named',
  accountTransferClaimTemplate: 'account-transfer-claim'
});
const OTHER_TEMPLATES: Readonly<Record<string, string>> = Object.freeze({
  mfaChangeTemplate: 'mfa-change',
  externalIdReleasedTemplate: 'external-id-released',
  accountDeletionScheduledTemplate: 'account-deletion-scheduled',
  accountDeletionReminderTemplate: 'account-deletion-reminder',
  accountDeletionBlockedTemplate: 'account-deletion-blocked',
  accountTransferStartedTemplate: 'account-transfer-started',
  accountTransferCancelledTemplate: 'account-transfer-cancelled',
  accountTransferLapsedTemplate: 'account-transfer-lapsed',
  accountTransferCompletedTemplate: 'account-transfer-completed',
  oauthReviewDecisionTemplate: 'oauth-review-decision'
});

/** The template names whose mails are given a one-time secret: the configured ones and the defaults. */
export function sensitiveMailTypes (config: ConfigReader): Set<string> {
  const types = new Set(Object.values(SENSITIVE_TEMPLATES));
  for (const key of Object.keys(SENSITIVE_TEMPLATES)) {
    const name = config.get('services:email:' + key);
    if (typeof name === 'string') types.add(name);
  }
  return types;
}

/** Each renamed template's name, to the name it has in the shipped set. */
function shippedTypes (config: ConfigReader): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, shipped] of [...Object.entries(SENSITIVE_TEMPLATES), ...Object.entries(OTHER_TEMPLATES)]) {
    const name = config.get('services:email:' + key);
    // A name several mails share: its own shipped one if any, else the first mail's.
    if (typeof name === 'string' && (name === shipped || !Object.hasOwn(out, name))) out[name] = shipped;
  }
  return out;
}

const HOST_NAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
// A domain under which anyone may register a name: a wildcard on it would
// allow any host (`*.com`, `*.co.uk`). One label is always one; these are the
// common two-label ones.
const PUBLIC_SECOND_LEVEL = /^(ac|co|com|edu|go|gov|mil|ne|net|or|org)\.[a-z]{2}$/;

/**
 * Why an entry of `services.email.templateLinkHosts` is refused, or null: a
 * host name, or `*.` followed by a domain that is not a public suffix (the
 * wildcard stands for one label: `*.example.com` allows `cdn.example.com`,
 * not `example.com` nor `a.b.example.com`).
 */
export function linkHostEntryProblem (entry: unknown): string | null {
  if (typeof entry !== 'string') return 'is not a host name';
  const name = entry.toLowerCase();
  const host = name.startsWith('*.') ? name.slice(2) : name;
  if (!HOST_NAME.test(host) || host.includes('..')) {
    return 'is not a host name (no scheme, port or path; a wildcard is one leading `*.` label)';
  }
  if (host !== name && (!host.includes('.') || PUBLIC_SECOND_LEVEL.test(host))) return 'is a wildcard on a public suffix';
  return null;
}

/** What is wrong with `services.email.templateLinkHosts` (boot and check-config refuse it). */
export function templateLinkHostsProblems (config: ConfigReader): string[] {
  const value = config.get('services:email:templateLinkHosts');
  if (value == null) return [];
  if (!Array.isArray(value)) return ['services.email.templateLinkHosts must be a list of host names'];
  return value.flatMap((entry) => {
    const problem = linkHostEntryProblem(entry);
    return problem == null ? [] : [`services.email.templateLinkHosts: ${JSON.stringify(entry)} ${problem}`];
  });
}

/**
 * The hosts a secret template may link to: those of the pages and services an
 * owner (or the configuration files) set, `dns.domain` and its subdomains
 * (as `.domain`), and `services.email.templateLinkHosts` (host names and
 * `*.domain` wildcards). Never of a key an administrator without
 * `config:security` writes (`service.home`, `service.support`,
 * `service.terms`).
 */
export function templateLinkHosts (config: ConfigReader): string[] {
  const hosts = new Set<string>();
  for (const key of ['auth:passwordResetPageURL', 'auth:emailVerificationPageURL', 'service:account', 'portal:url', 'dnsLess:publicUrl']) {
    const value = config.get(key);
    if (typeof value !== 'string' || !/^https?:/i.test(value)) continue;
    try { hosts.add(new URL(value).hostname.toLowerCase()); } catch { /* not an address: no host */ }
  }
  const domain = config.get('dns:domain');
  if (typeof domain === 'string' && HOST_NAME.test(domain.toLowerCase())) hosts.add('.' + domain.toLowerCase());
  const extra = config.get('services:email:templateLinkHosts');
  for (const name of Array.isArray(extra) ? extra : []) {
    if (linkHostEntryProblem(name) == null) hosts.add(String(name).toLowerCase());
  }
  return [...hosts];
}

/** The rules of `mail/src/templateSet.ts` for this core's configuration. */
export function mailTemplateRules (config: ConfigReader): { linkHosts: string[]; shippedTypes: Record<string, string>; defaultLang: string } {
  const lang = config.get('services:email:defaultLang');
  return {
    linkHosts: templateLinkHosts(config),
    shippedTypes: shippedTypes(config),
    defaultLang: typeof lang === 'string' && lang !== '' ? lang : 'en'
  };
}
