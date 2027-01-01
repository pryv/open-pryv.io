/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * What this core offers to the administration portal: a fixed, in-code list
 * of capabilities (a portal module declares the ones it needs and is hidden
 * when one is missing). A capability is named like the first part of the
 * permissions that act on it (`users` for `users:read`). The list is part of
 * the portal contract: names are added, never renamed.
 *
 * Gating is presentation only: every route still checks its permission.
 */

type ConfigReader = { get: (key: string) => unknown };

type CapabilityDef = { name: string; offered?: (config: ConfigReader) => boolean };

const CAPABILITIES: readonly CapabilityDef[] = Object.freeze([
  { name: 'setup' },
  { name: 'roles' },
  { name: 'claimCodes' },
  { name: 'users' },
  { name: 'invitations' },
  { name: 'cores' },
  { name: 'config' },
  // The rows of one core in the platform store (per-core keys).
  { name: 'coreConfig' },
  { name: 'configEffective' },
  { name: 'certs', offered: (c) => c.get('letsEncrypt:enabled') === true },
  { name: 'dns', offered: (c) => c.get('dns:active') === true },
  { name: 'mail', offered: (c) => c.get('services:email:method') === 'in-process' },
  { name: 'observability' },
  { name: 'migrations' },
  { name: 'integrity' },
  { name: 'audit', offered: (c) => c.get('audit:active') !== false },
  { name: 'erasures' },
  { name: 'extId' },
  { name: 'autoDeletion' },
  { name: 'delegation', offered: (c) => c.get('delegation:active') !== false },
  { name: 'oauthClients' },
  { name: 'publishers' },
  { name: 'bootstrap' },
  { name: 'managedStorage', offered: (c) => c.get('managedStorage:active') === true },
  // Script tokens: listed and revoked on every core; minted where `admin.scriptTokens.accept` is true.
  { name: 'adminTokens' }
]);

/** Every capability name this release knows. */
export const CAPABILITY_NAMES: readonly string[] = Object.freeze(CAPABILITIES.map((c) => c.name));

/**
 * The capabilities this core offers with its configuration: the built-in ones
 * it offers, then the platform's own (`portal.customCapabilities`).
 */
export function offeredCapabilities (config: ConfigReader): string[] {
  const builtIn = CAPABILITIES.filter((c) => c.offered == null || c.offered(config)).map((c) => c.name);
  return [...builtIn, ...customCapabilities(config)];
}

export type CustomCapabilitiesReport = { problems: Array<{ message: string; path: string[] }>; warnings: string[] };

/**
 * A capability name of the platform's own: `x-` then 1 to 40 of lowercase
 * letters, digits and `-` (never a built-in name, which has no `x-` prefix).
 */
export const CUSTOM_CAPABILITY_RE = /^x-[a-z0-9-]{1,40}$/;
/** Most names `portal.customCapabilities` may list. */
export const MAX_CUSTOM_CAPABILITIES = 50;

const KEY = 'portal.customCapabilities';

/**
 * The capability names of `portal.customCapabilities` (per platform, read at
 * use: the files, or the platform store), offered to the platform's own portal modules: the valid names, in
 * the listed order, each once. They gate portal modules only; no server
 * route reads them.
 */
export function customCapabilities (config: ConfigReader): string[] {
  const raw = config.get('portal:customCapabilities');
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const name of raw) {
    if (typeof name === 'string' && CUSTOM_CAPABILITY_RE.test(name) && !out.includes(name)) out.push(name);
    if (out.length === MAX_CUSTOM_CAPABILITIES) break;
  }
  return out;
}

/**
 * Problems (the boot refuses them) and warnings of `portal.customCapabilities`
 * (read by `describeAdminConfig`): a list of at most 50 names matching
 * `x-<name>`; a name listed twice is a warning.
 */
export function describeCustomCapabilities (config: ConfigReader): CustomCapabilitiesReport {
  const problems: CustomCapabilitiesReport['problems'] = [];
  const warnings: string[] = [];
  const raw = config.get('portal:customCapabilities');
  if (raw == null) return { problems, warnings };
  if (!Array.isArray(raw)) {
    problems.push({ message: `${KEY} must be a list of capability names (x-<name>), or absent`, path: ['portal', 'customCapabilities'] });
    return { problems, warnings };
  }
  if (raw.length > MAX_CUSTOM_CAPABILITIES) {
    problems.push({ message: `${KEY} lists ${raw.length} names: at most ${MAX_CUSTOM_CAPABILITIES}`, path: ['portal', 'customCapabilities'] });
  }
  const seen = new Set<string>();
  raw.forEach((name: unknown, i: number) => {
    if (typeof name !== 'string' || !CUSTOM_CAPABILITY_RE.test(name)) {
      problems.push({
        message: `${KEY}[${i}] holds ${JSON.stringify(name)}: a name is x- then 1 to 40 of a-z 0-9 - (e.g. x-reports)`,
        path: ['portal', 'customCapabilities', String(i)]
      });
    } else if (seen.has(name)) {
      warnings.push(`${KEY} lists "${name}" more than once`);
    } else {
      seen.add(name);
    }
  });
  return { problems, warnings };
}
