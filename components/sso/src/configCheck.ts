/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The checks of the third-party sign-in configuration (`sso.*`), shared by
 * the boot (config/plugins/config-validation.js), `bin/check-config.js` and
 * the cross-check of the `sso.*` rows of a core in the platform store (a row
 * cannot turn sign-in on where the boot would refuse it). Only while
 * `sso.enabled` is true. No message quotes a value of the providers (their
 * client secrets are sealed in the store, their issuers with them).
 *
 * - Single-core / dnsLess only: `sso.enabled` with the embedded DNS
 *   (`dns.active: true`) is refused (per-core callback URIs and a cross-core
 *   session handoff have no answer yet).
 * - `sharedSecrets.enabled` must be true: the callback hands the session token
 *   to the auth app through a one-time shared secret, never through the URL.
 * - `sso.callbackBaseURL`, when set, is an https URL; `sso.landingPageURL`
 *   holds no fragment (the callback appends its result as one).
 * - `sso.providers` is a map keyed by url-safe ids, each with an https
 *   `issuer` and a `clientId` and `clientSecret` that are set.
 */

type Reader = { get: (key: string) => unknown };

/** A problem as the boot reports it: the message, the configuration path, details (never a value of a provider). */
export type SsoProblem = { message: string; path: string[]; payload: Record<string, unknown> };

export const SSO_PROVIDER_ID_RE = /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/;

/** A value that leaves the feature non-functional: unset, empty, or a placeholder (`REPLACE ...`, `${VAR}`). */
export function isMissingOrSentinel (value: unknown): boolean {
  if (value == null) return true;
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (value.includes('REPLACE')) return true;
  return /\$\{[A-Z_][A-Z0-9_]*\}/.test(value);
}

function isHttpsUrl (value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** The structural problems of the `sso` block while it is enabled (the boot's `checkSsoConfig`). */
export function ssoConfigProblems (config: Reader): SsoProblem[] {
  const problems: SsoProblem[] = [];
  if (config.get('sso:enabled') !== true) return problems;
  if (config.get('dns:active') === true) {
    problems.push({
      message: "'sso.enabled: true' is single-core / dnsLess only in this version and cannot run with the embedded DNS ('dns.active: true'). Multi-core SSO is deferred: disable one of the two.",
      path: ['sso', 'enabled'],
      payload: { 'dns.active': true }
    });
  }
  if (config.get('sharedSecrets:enabled') === false) {
    problems.push({
      message: "'sso.enabled: true' requires 'sharedSecrets.enabled: true': the sign-in callback hands the session token to the auth app via a one-time shared secret and never through the URL. Enable shared secrets, or disable SSO.",
      path: ['sso', 'enabled'],
      payload: { 'sharedSecrets.enabled': false }
    });
  }
  const callbackBaseURL = config.get('sso:callbackBaseURL');
  if (typeof callbackBaseURL === 'string' && callbackBaseURL !== '' && !isHttpsUrl(callbackBaseURL)) {
    problems.push({ message: 'sso.callbackBaseURL must be a valid https URL when set.', path: ['sso', 'callbackBaseURL'], payload: {} });
  }
  const landingPageURL = config.get('sso:landingPageURL');
  if (typeof landingPageURL === 'string' && landingPageURL.includes('#')) {
    problems.push({
      message: 'sso.landingPageURL must not contain a URL fragment ("#..."): the sign-in callback appends its result as a fragment and an existing one would corrupt it.',
      path: ['sso', 'landingPageURL'],
      payload: {}
    });
  }
  const providers = config.get('sso:providers');
  // No providers: the feature soft-degrades to no routes.
  if (providers == null || typeof providers !== 'object') return problems;
  // A map keyed by provider id, not a list: array indices would pass the slug check and mount `/auth/sso/0/...`.
  if (Array.isArray(providers)) {
    problems.push({
      message: 'sso.providers must be a map keyed by provider id (e.g. `providers:` then `  google: {...}`), not a list.',
      path: ['sso', 'providers'],
      payload: {}
    });
    return problems;
  }
  for (const id of Object.keys(providers)) {
    const base = ['sso', 'providers', id];
    if (!SSO_PROVIDER_ID_RE.test(id)) {
      problems.push({
        message: `sso provider id '${id}' must be a url-safe slug (lowercase letters/digits, '-' or '_'): it appears in callback paths and platform field names.`,
        path: base,
        payload: { id }
      });
    }
    const provider = ((providers as Record<string, unknown>)[id] ?? {}) as Record<string, unknown>;
    if (isMissingOrSentinel(provider.issuer)) {
      problems.push({ message: `sso.providers.${id}.issuer is missing or unset.`, path: base.concat('issuer'), payload: { id } });
    } else if (!isHttpsUrl(provider.issuer)) {
      problems.push({ message: `sso.providers.${id}.issuer must be a valid https URL.`, path: base.concat('issuer'), payload: { id } });
    }
    for (const key of ['clientId', 'clientSecret']) {
      if (isMissingOrSentinel(provider[key])) {
        problems.push({ message: `sso.providers.${id}.${key} is missing or unset (required for a configured provider).`, path: base.concat(key), payload: { id } });
      }
    }
  }
  return problems;
}

/**
 * Every problem of the `sso` block while it is enabled, as messages: the
 * structural ones, and the values the boot requires then (`sso.landingPageURL`
 * with providers; `sso.stateKey`, a line of each core's files, unless
 * `opts.stateKey === false`, for a caller that checks it on its own).
 */
export function describeSsoConfig (config: Reader, opts: { stateKey?: boolean } = {}): string[] {
  const out = ssoConfigProblems(config).map((p) => p.message);
  if (config.get('sso:enabled') !== true) return out;
  const providers = config.get('sso:providers');
  const count = providers != null && typeof providers === 'object' && !Array.isArray(providers) ? Object.keys(providers).length : 0;
  if (count > 0 && isMissingOrSentinel(config.get('sso:landingPageURL'))) {
    out.push('sso.landingPageURL is missing or unset (required when sso.enabled is true and providers are configured).');
  }
  const stateKey = config.get('sso:stateKey');
  if (opts.stateKey !== false && (typeof stateKey !== 'string' || isMissingOrSentinel(stateKey))) {
    out.push('sso.stateKey is missing or unset on this core (a line of its configuration files: it signs the sign-in state cookie); required when sso.enabled is true.');
  }
  return out;
}
