/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The `limits` config block: the size limits of stored fields
 * (`limits.fields`, `limits.accesses`, `limits.events`), the optional quotas
 * of one account (`limits.account`), and the check of every `limits` key.
 *
 * One shared reading for the boot validation, `bin/check-config.js`, the
 * operator report and the API methods that apply the limits, so they can
 * never disagree.
 */

type AccountLimits = {
  /** Quotas of one account, 0 = none. */
  maxEvents: number;
  maxAttachmentBytes: number;
  maxAccesses: number;
  /** Size limits of stored fields, 0 = none. */
  maxClientDataBytes: number;
  maxDescriptionBytes: number;
  maxPermissions: number;
  maxAttachments: number;
  maxContentBytes: number;
};

const ACCOUNT_LIMIT_DEFAULTS: Readonly<AccountLimits> = Object.freeze({
  maxEvents: 0,
  maxAttachmentBytes: 0,
  maxAccesses: 0,
  maxClientDataBytes: 64 * 1024,
  maxDescriptionBytes: 64 * 1024,
  maxPermissions: 1000,
  maxAttachments: 100,
  maxContentBytes: 10 * 1024 * 1024
});

/** The config key of each limit. */
const ACCOUNT_LIMIT_KEYS: Readonly<Record<keyof AccountLimits, string>> = Object.freeze({
  maxEvents: 'limits.account.maxEvents',
  maxAttachmentBytes: 'limits.account.maxAttachmentBytes',
  maxAccesses: 'limits.account.maxAccesses',
  maxClientDataBytes: 'limits.fields.maxClientDataBytes',
  maxDescriptionBytes: 'limits.fields.maxDescriptionBytes',
  maxPermissions: 'limits.accesses.maxPermissions',
  maxAttachments: 'limits.events.maxAttachments',
  maxContentBytes: 'limits.events.maxContentBytes'
});

/** The other keys of the `limits` block, checked the same way at boot. */
const OTHER_LIMIT_KEYS: readonly string[] = Object.freeze([
  'limits.batch.maxTotalItems',
  'limits.requests.maxInflightPerUser',
  'limits.requests.maxInflightPerAccess',
  'limits.json.maxDepth',
  'limits.json.maxObjectKeys',
  'limits.streams.maxDepth',
  'limits.streams.maxPerAccount',
  'limits.audit.maxConcurrentReadsPerAccess',
  'limits.audit.maxReadWaitMs',
  'limits.events.maxStreamIds',
  'limits.routing.unknownNamesPerClientPerMinute'
]);

/** Applied by the upload parser when the `uploads` settings are absent. */
const UPLOAD_DEFAULTS = Object.freeze({ maxSizeMb: 50, maxFiles: 10 });

function isCount (value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * The keys under `limits` that are no setting: a typo in a group or key name
 * would otherwise leave the limit it meant at its default without a word.
 */
function unknownLimitKeys (limits: unknown): string[] {
  const known = new Set([...Object.values(ACCOUNT_LIMIT_KEYS), ...OTHER_LIMIT_KEYS]);
  const groups = new Set([...known].map((key) => key.split('.')[1]));
  const unknown: string[] = [];
  const isBlock = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  for (const [group, leaves] of isBlock(limits) ? Object.entries(limits) : []) {
    if (!groups.has(group) || (leaves != null && !isBlock(leaves))) unknown.push('limits.' + group);
    else for (const name of Object.keys(leaves ?? {})) if (!known.has(`limits.${group}.${name}`)) unknown.push(`limits.${group}.${name}`);
  }
  return unknown;
}

/** The limits to apply (the default when a key is absent or invalid, 0 = off). */
function readAccountLimits (get: (key: string) => unknown): AccountLimits {
  const limits = { ...ACCOUNT_LIMIT_DEFAULTS };
  for (const name of Object.keys(limits) as Array<keyof AccountLimits>) {
    const value = get(ACCOUNT_LIMIT_KEYS[name].split('.').join(':'));
    if (isCount(value)) limits[name] = value;
  }
  return limits;
}

/** The optional methods of the local data store the event and byte quotas need. */
const LOCAL_USAGE_METHODS: readonly string[] = Object.freeze(['getLocalUsage', 'countLocalEvents']);

/**
 * Why the quotas set cannot be applied by a local data store lacking
 * `missingMethods`; null when they can.
 */
function unenforceableQuotas (limits: AccountLimits, missingMethods: readonly string[]): string | null {
  if (missingMethods.length === 0) return null;
  const set = (['maxEvents', 'maxAttachmentBytes'] as const).filter((name) => limits[name] > 0);
  if (set.length === 0) return null;
  return `${set.map((name) => ACCOUNT_LIMIT_KEYS[name]).join(' and ')} cannot be applied: the local data store has no ${missingMethods.join(', ')}. ` +
    'Update the store, or set the quota to 0.';
}

type CustomStoreDef = { id?: unknown; path?: unknown; override?: unknown };

/**
 * The same for the local store this core will run with: the engine's, or the
 * custom one replacing it (`custom.dataStores`, `id: local` with `override`),
 * which `load` reads. For the master: a quota that cannot be counted would
 * refuse every creation, and a worker refusing to start is only restarted.
 */
function quotaStoreProblem (get: (key: string) => unknown, engineStore: unknown, load: (path: string) => unknown): string | null {
  const limits = readAccountLimits(get);
  if (unenforceableQuotas(limits, LOCAL_USAGE_METHODS) == null) return null;
  const custom = (get('custom:dataStores') ?? []) as CustomStoreDef[];
  // the last one wins the id
  const replacing = Array.isArray(custom) ? custom.filter((def) => def?.id === 'local' && def.override === true).at(-1) : undefined;
  let store = engineStore as Record<string, unknown> | null | undefined;
  if (replacing != null) {
    const loaded = load(String(replacing.path)) as Record<string, unknown> & { default?: unknown };
    store = (loaded.default ?? loaded) as Record<string, unknown>;
  }
  return unenforceableQuotas(limits, LOCAL_USAGE_METHODS.filter((method) => typeof store?.[method] !== 'function'));
}

type LimitsReport = { problems: Array<{ path: string[]; message: string }>; warnings: string[] };

function positiveOr (value: unknown, fallback: number): number {
  const n = Number(value);
  return (value != null && Number.isFinite(n) && n > 0) ? n : fallback;
}

/**
 * What is wrong with the `limits` block. A typo must not silently turn a limit
 * off or back to its default: every key set is an integer >= 0.
 *
 * @param get Reads one config key (`a:b:c` form).
 */
function describeLimits (get: (key: string) => unknown): LimitsReport {
  const problems: LimitsReport['problems'] = [];
  const warnings: string[] = [];
  const keys = [...Object.values(ACCOUNT_LIMIT_KEYS), ...OTHER_LIMIT_KEYS];
  for (const key of keys) {
    const value = get(key.split('.').join(':'));
    if (value == null) continue;
    if (!isCount(value)) problems.push({ path: key.split('.'), message: 'must be an integer >= 0 (0 turns the limit off)' });
  }
  if (get('limits:batch:maxTotalItems') === 0) {
    warnings.push('limits.batch.maxTotalItems is 0: this limit cannot be turned off, its default applies.');
  }
  for (const key of unknownLimitKeys(get('limits'))) warnings.push(`${key} is not a setting: it has no effect.`);
  const limits = readAccountLimits(get);
  const maxSizeMb = positiveOr(get('uploads:maxSizeMb'), UPLOAD_DEFAULTS.maxSizeMb);
  if (limits.maxContentBytes > maxSizeMb * 1024 * 1024) {
    warnings.push(`limits.events.maxContentBytes (${limits.maxContentBytes}) is above uploads.maxSizeMb (${maxSizeMb} MB): ` +
      'a request body is refused before it can reach it.');
  }
  const maxFiles = positiveOr(get('uploads:maxFiles'), UPLOAD_DEFAULTS.maxFiles);
  if (limits.maxAttachments > 0 && limits.maxAttachments < maxFiles) {
    warnings.push(`limits.events.maxAttachments (${limits.maxAttachments}) is below uploads.maxFiles (${maxFiles}): ` +
      'one request may carry more files than an event may hold.');
  }
  return { problems, warnings };
}

export { ACCOUNT_LIMIT_DEFAULTS, ACCOUNT_LIMIT_KEYS, OTHER_LIMIT_KEYS, LOCAL_USAGE_METHODS, readAccountLimits, describeLimits, unenforceableQuotas, quotaStoreProblem };
export type { AccountLimits };
