/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Settings of the developer space (applications registered by accounts in
 * `oauth.clientRegistration.mode: delegated`):
 *
 *   oauth.developerTerms                PLATFORM-WIDE  { url, version } of the terms a developer accepts (null: none)
 *   oauth.clientRegistration.limits     PLATFORM-WIDE  { appsPerAccount, creationsPerDay }
 *   oauth.clientRegistration.audiences  PLATFORM-WIDE  the audiences a developer's client may list (empty: none)
 *
 * A developer's client names each audience it lists exactly as an entry of
 * `audiences` (an absolute https URL, or the per-user form
 * `https://{username}.<host>/...`). Empty or absent: a developer's client may
 * list none, so none can be registered (every registry client names at
 * least one audience). Clients the operator registers and metadata-document
 * clients are not concerned.
 *
 * Read at use (never cached at boot): by the developer API, the boot
 * validation (config/plugins/config-validation.js), `bin/check-config.js`
 * and the public portal settings (`GET /system/portal/settings`).
 */

import { clientRegistrationSettings, termsVersionProblem } from '../clientValidation.ts';
import type { RegistrationMode, WhoMayRegister } from '../clientValidation.ts';
import { audienceProbe } from '../audienceTemplate.ts';

type ConfigReader = { get: (key: string) => unknown };

export type DeveloperConfigReport = { problems: Array<{ message: string; path: string[] }>; warnings: string[] };

/** The terms a developer accepts, or null when the platform sets none. */
export type DeveloperTerms = { url: string; version: string };

/** What one account may register (`oauth.clientRegistration.limits`). */
export type DeveloperLimits = { appsPerAccount: number; creationsPerDay: number };

export const DEFAULT_LIMITS: Readonly<DeveloperLimits> = Object.freeze({ appsPerAccount: 20, creationsPerDay: 5 });
/** Upper bound of each limit. */
export const MAX_LIMIT = 1000;
const MAX_TERMS_URL = 2048;

function isPlainObject (v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function termsUrlProblem (url: unknown): string | null {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_TERMS_URL) return `must be an https URL of at most ${MAX_TERMS_URL} characters`;
  let u: URL;
  try { u = new URL(url); } catch { return 'is not a valid URL'; }
  if (u.protocol !== 'https:') return 'must be an https URL';
  if (u.username !== '' || u.password !== '') return 'must carry no user information';
  return null;
}

function limitProblem (v: unknown): string | null {
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_LIMIT ? null : `must be an integer from 1 to ${MAX_LIMIT}`;
}

/** Problems (the boot refuses them) and warnings of the developer space settings. */
export function describeDeveloperConfig (config: ConfigReader): DeveloperConfigReport {
  const problems: DeveloperConfigReport['problems'] = [];
  const warnings: string[] = [];
  const terms = config.get('oauth:developerTerms');
  if (terms != null) {
    if (!isPlainObject(terms)) {
      problems.push({ message: 'oauth.developerTerms must be an object { url, version } (or null)', path: ['oauth', 'developerTerms'] });
    } else {
      for (const k of Object.keys(terms)) {
        if (k !== 'url' && k !== 'version') problems.push({ message: `oauth.developerTerms.${k} is not a setting (known: url, version)`, path: ['oauth', 'developerTerms', k] });
      }
      const url = terms.url ?? null;
      const version = terms.version ?? null;
      if ((url == null) !== (version == null)) {
        problems.push({ message: 'oauth.developerTerms: url and version go together (both set, or both null)', path: ['oauth', 'developerTerms'] });
      } else if (url != null) {
        const up = termsUrlProblem(url);
        if (up != null) problems.push({ message: 'oauth.developerTerms.url ' + up, path: ['oauth', 'developerTerms', 'url'] });
        const vp = termsVersionProblem(version);
        if (vp != null) problems.push({ message: 'oauth.developerTerms.version ' + vp, path: ['oauth', 'developerTerms', 'version'] });
      }
    }
  }
  const limits = config.get('oauth:clientRegistration:limits');
  if (limits != null) {
    if (!isPlainObject(limits)) {
      problems.push({ message: 'oauth.clientRegistration.limits must be an object { appsPerAccount, creationsPerDay }', path: ['oauth', 'clientRegistration', 'limits'] });
    } else {
      for (const k of Object.keys(limits)) {
        if (k !== 'appsPerAccount' && k !== 'creationsPerDay') {
          problems.push({ message: `oauth.clientRegistration.limits.${k} is not a setting (known: appsPerAccount, creationsPerDay)`, path: ['oauth', 'clientRegistration', 'limits', k] });
          continue;
        }
        const p = limitProblem(limits[k]);
        if (p != null) problems.push({ message: `oauth.clientRegistration.limits.${k} ` + p, path: ['oauth', 'clientRegistration', 'limits', k] });
      }
    }
  }
  const audiences = config.get('oauth:clientRegistration:audiences');
  if (audiences != null) {
    if (!Array.isArray(audiences) || audiences.length > MAX_AUDIENCES) {
      problems.push({ message: `oauth.clientRegistration.audiences must be a list of at most ${MAX_AUDIENCES} audiences`, path: ['oauth', 'clientRegistration', 'audiences'] });
    } else {
      for (const a of audiences) {
        const p = audienceEntryProblem(a);
        if (p != null) problems.push({ message: 'oauth.clientRegistration.audiences: ' + p, path: ['oauth', 'clientRegistration', 'audiences'] });
      }
    }
  }
  const delegated = clientRegistrationSettings(config).mode === 'delegated';
  if (delegated && developerTerms(config) == null && problems.length === 0) {
    warnings.push("'oauth.developerTerms' is not set while oauth.clientRegistration.mode is delegated: developers register " +
      'applications without accepting any terms of this platform.');
  }
  if (delegated && problems.length === 0 && developerAudiences(config).length === 0) {
    warnings.push("'oauth.clientRegistration.audiences' is empty while oauth.clientRegistration.mode is delegated: a developer's " +
      'application may name no audience, so none can be registered. List the resource URLs developers may ask tokens for.');
  }
  return { problems, warnings };
}

const MAX_AUDIENCES = 100;

/** Why an entry of `oauth.clientRegistration.audiences` is refused, or null. */
function audienceEntryProblem (a: unknown): string | null {
  if (typeof a !== 'string' || a.length === 0 || a.length > 2048) return JSON.stringify(a) + ' must be a text of 1 to 2048 characters';
  const checked = audienceProbe(a);
  if ('problem' in checked) return checked.problem;
  let u: URL | null = null;
  try { u = new URL(checked.probe); } catch { u = null; }
  if (u == null || u.protocol !== 'https:' || u.hash !== '' || u.username !== '' || u.password !== '') {
    return JSON.stringify(a) + ' must be an absolute https URL without fragment or user information';
  }
  return null;
}

/** The audiences a developer's client may list (read at use; an invalid list: none). */
export function developerAudiences (config: ConfigReader): string[] {
  const raw = config.get('oauth:clientRegistration:audiences');
  if (!Array.isArray(raw) || raw.length > MAX_AUDIENCES || raw.some((a) => audienceEntryProblem(a) != null)) return [];
  return [...raw as string[]];
}

/** The audiences of a registration the platform list does not hold (compared as written). */
export function audiencesOutsideBound (config: ConfigReader, audiences: unknown): string[] {
  const allowed = new Set(developerAudiences(config));
  return (Array.isArray(audiences) ? audiences : []).filter((a) => !allowed.has(a as string)).map(String);
}

/** The terms in force, or null (none set, or set with a problem: the boot refuses those). */
export function developerTerms (config: ConfigReader): DeveloperTerms | null {
  const terms = config.get('oauth:developerTerms');
  if (!isPlainObject(terms) || terms.url == null || terms.version == null) return null;
  if (termsUrlProblem(terms.url) != null || termsVersionProblem(terms.version) != null) return null;
  return { url: terms.url as string, version: terms.version as string };
}

/** The limits in force (a missing or invalid one: its default). */
export function developerLimits (config: ConfigReader): DeveloperLimits {
  const raw = config.get('oauth:clientRegistration:limits');
  const l = isPlainObject(raw) ? raw : {};
  return {
    appsPerAccount: limitProblem(l.appsPerAccount) == null ? l.appsPerAccount as number : DEFAULT_LIMITS.appsPerAccount,
    creationsPerDay: limitProblem(l.creationsPerDay) == null ? l.creationsPerDay as number : DEFAULT_LIMITS.creationsPerDay,
  };
}

/** The registration policy as the developer space shows it. */
export type DeveloperPolicy = { registration: RegistrationMode; whoMayRegister: WhoMayRegister };

/** The registration policy in force (read at use: follows a change of the settings at once). */
export function developerPolicy (config: ConfigReader): DeveloperPolicy {
  const s = clientRegistrationSettings(config);
  return { registration: s.mode, whoMayRegister: s.whoMayRegister };
}

/**
 * Fields the developer space adds to the public portal settings: the
 * registration policy, non-secret, so the developer modules know whether the
 * developer API is available without an administrator session.
 */
export function developerView (config: ConfigReader): { developer: DeveloperPolicy } {
  return { developer: developerPolicy(config) };
}
