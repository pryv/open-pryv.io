/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The registration of a developer's client: the fields an account may set
 * on a client it registers (`oauthApps.create`, and the content of a draft
 * event read by `oauthApps.submit`). Everything else on the row is the
 * server's or the operator's: the id, `origin`, `owner`, `kind` (always
 * `registry`), the secret, `regions` (from the publisher row), the status and
 * its trail, the app review, the testers, and every exception an operator
 * grants a curated client (features, introspection, token exchange, any
 * audience, plain-http redirects, lifetimes, entry ceiling, token response
 * extras, launch types).
 *
 * The row built from a registration then goes through the same rules as any
 * client row (`clientRegistry.checkedClientRow`).
 */

import { localizedTextProblem, logoUriProblem, untrustedRedirectUrisProblem } from '../clientRegistry.ts';
import { CLIENT_ASSERTION_ALGS } from '../jwks.ts';
import type { OAuthClient } from '../storage.ts';

/** The fields a registration may hold. */
export const REGISTRATION_FIELDS = [
  'name', 'description', 'logoUri', 'clientUri', 'policyUri', 'tosUri', 'contacts', 'softwareId',
  'redirectUris', 'scope', 'allowedAudiences', 'grantTypes', 'applicationType', 'subjectType',
  'tokenEndpointAuthMethod', 'jwks', 'jwksUri', 'tokenEndpointAuthSigningAlgs',
] as const;

export type Registration = Partial<Pick<OAuthClient, typeof REGISTRATION_FIELDS[number]>>;

const GRANT_TYPES = ['authorization_code', 'refresh_token'];
const AUTH_METHODS = ['none', 'client_secret_basic', 'private_key_jwt'];
const MAX_REDIRECT_URIS = 20;
const MAX_URI_LENGTH = 2048;
const MAX_SCOPE_TOKENS = 100;
const MAX_SCOPE_TOKEN_LENGTH = 512;
const MAX_AUDIENCES = 20;
const MAX_CONTACTS = 10;
const MAX_CONTACT_LENGTH = 256;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function isPlainObject (v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function httpsUrlProblem (v: unknown): string | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_URI_LENGTH) return `must be an https URL of at most ${MAX_URI_LENGTH} characters`;
  let u: URL;
  try { u = new URL(v); } catch { return 'is not a valid URL'; }
  if (u.protocol !== 'https:') return 'must be an https URL';
  if (u.username !== '' || u.password !== '' || u.hash !== '') return 'must carry no user information and no fragment';
  return null;
}

function stringList (v: unknown, max: number, maxLength: number): string[] | null {
  if (!Array.isArray(v) || v.length > max) return null;
  if (v.some((s) => typeof s !== 'string' || s.length === 0 || s.length > maxLength || CONTROL_RE.test(s))) return null;
  return v as string[];
}

/** Why a registration is refused (each problem a line), with the fields it sets when it is not. */
export function parseRegistration (input: unknown): { problems: string[]; registration: Registration } {
  const problems: string[] = [];
  const reg: Record<string, unknown> = {};
  if (!isPlainObject(input)) return { problems: ['a registration must be an object'], registration: {} };
  const unknown = Object.keys(input).filter((k) => !(REGISTRATION_FIELDS as readonly string[]).includes(k));
  if (unknown.length > 0) {
    problems.push('not a field a developer sets: ' + unknown.join(', ') + ' (known: ' + REGISTRATION_FIELDS.join(', ') + ')');
  }
  const v = input;

  if (v.name == null) {
    problems.push('name is required');
  } else {
    const p = localizedTextProblem(v.name, 128, false);
    if (p != null) problems.push('name: ' + p); else reg.name = v.name;
  }
  if (v.description != null) {
    const p = localizedTextProblem(v.description, 1024, true);
    if (p != null) problems.push('description: ' + p); else reg.description = v.description;
  }
  if (v.logoUri != null) {
    const p = logoUriProblem(v.logoUri);
    if (p != null) problems.push('logoUri: ' + p); else reg.logoUri = v.logoUri;
  }
  for (const k of ['clientUri', 'policyUri', 'tosUri'] as const) {
    if (v[k] == null) continue;
    const p = httpsUrlProblem(v[k]);
    if (p != null) problems.push(k + ' ' + p); else reg[k] = v[k];
  }
  if (v.contacts != null) {
    const list = stringList(v.contacts, MAX_CONTACTS, MAX_CONTACT_LENGTH);
    if (list == null) problems.push(`contacts must be a list of at most ${MAX_CONTACTS} texts`); else reg.contacts = list;
  }
  if (v.softwareId != null) {
    if (typeof v.softwareId !== 'string' || v.softwareId.length === 0 || v.softwareId.length > 256 || CONTROL_RE.test(v.softwareId)) {
      problems.push('softwareId must be 1 to 256 printable characters');
    } else reg.softwareId = v.softwareId;
  }

  // The rules of every client the operator did not register: a consent UI
  // hands the user-agent to this URI, so web addresses only (https, plain
  // http on a loopback host).
  const redirectProblem = untrustedRedirectUrisProblem(v.redirectUris, MAX_REDIRECT_URIS);
  if (redirectProblem != null) {
    problems.push('redirectUris: ' + redirectProblem);
  } else {
    reg.redirectUris = [...v.redirectUris as string[]];
  }

  const scope = typeof v.scope === 'string'
    ? v.scope.split(/\s+/).filter((t) => t !== '')
    : stringList(v.scope, MAX_SCOPE_TOKENS, MAX_SCOPE_TOKEN_LENGTH);
  if (scope == null || scope.length === 0 || scope.length > MAX_SCOPE_TOKENS || scope.some((t) => t.length > MAX_SCOPE_TOKEN_LENGTH)) {
    problems.push(`scope must be 1 to ${MAX_SCOPE_TOKENS} scope tokens (a list, or a space-separated text)`);
  } else if (scope.some((t) => t.startsWith('cmc:'))) {
    problems.push('scope: cmc:<offer> tokens belong to app-account clients');
  } else {
    reg.scope = [...new Set(scope)];
  }

  if (v.allowedAudiences != null) {
    const list = stringList(v.allowedAudiences, MAX_AUDIENCES, MAX_URI_LENGTH);
    if (list == null) problems.push(`allowedAudiences must be a list of at most ${MAX_AUDIENCES} https URLs`); else reg.allowedAudiences = list;
  }

  if (v.grantTypes != null) {
    const list = stringList(v.grantTypes, GRANT_TYPES.length, 64);
    if (list == null || list.some((g) => !GRANT_TYPES.includes(g)) || !list.includes('authorization_code')) {
      problems.push('grantTypes must list authorization_code, and refresh_token or nothing else');
    } else reg.grantTypes = [...new Set(list)];
  } else {
    reg.grantTypes = [...GRANT_TYPES];
  }

  if (v.applicationType != null) {
    if (v.applicationType !== 'web' && v.applicationType !== 'native') problems.push('applicationType must be web or native');
    else reg.applicationType = v.applicationType;
  }
  if (v.subjectType != null) {
    if (v.subjectType !== 'public' && v.subjectType !== 'pairwise') problems.push('subjectType must be public or pairwise');
    else reg.subjectType = v.subjectType;
  }

  const method = v.tokenEndpointAuthMethod ?? 'none';
  if (!AUTH_METHODS.includes(method as string)) {
    problems.push('tokenEndpointAuthMethod must be one of ' + AUTH_METHODS.join(', '));
  } else {
    reg.tokenEndpointAuthMethod = method;
  }
  if (v.jwks != null || v.jwksUri != null || v.tokenEndpointAuthSigningAlgs != null) {
    if (method !== 'private_key_jwt') {
      problems.push('jwks, jwksUri and tokenEndpointAuthSigningAlgs go with tokenEndpointAuthMethod private_key_jwt only');
    } else {
      if (v.jwks != null) reg.jwks = v.jwks;
      if (v.jwksUri != null) reg.jwksUri = v.jwksUri;
      if (v.tokenEndpointAuthSigningAlgs != null) {
        const algs = stringList(v.tokenEndpointAuthSigningAlgs, CLIENT_ASSERTION_ALGS.length, 16);
        if (algs == null) problems.push('tokenEndpointAuthSigningAlgs must be a list of ' + CLIENT_ASSERTION_ALGS.join(', '));
        else reg.tokenEndpointAuthSigningAlgs = algs;
      }
    }
  }
  return { problems, registration: reg as Registration };
}

/**
 * The row a registration gives over a base row: every registration field
 * comes from the registration (a field it leaves out is removed), every
 * other field from the base.
 */
export function applyRegistration (base: OAuthClient, registration: Registration): OAuthClient {
  const row: Record<string, unknown> = { ...base };
  for (const k of REGISTRATION_FIELDS) delete row[k];
  return { ...row, ...registration } as OAuthClient;
}
