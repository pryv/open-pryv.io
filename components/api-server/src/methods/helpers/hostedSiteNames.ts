/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The names a row of hosted sites (`hostedSites`) may not take, because
 * something of the platform holds them already: an account (the site would
 * take its host `<name>.<domain>`), a core id, a name a core answers itself
 * (its `dns.staticEntries` keys, its OAuth issuer label, as each core
 * advertises them on its core-info row), or a DNS record of the platform
 * store. The API refuses such a write (409 `hosted-site-name-in-use`); each
 * core's boot leaves out a row site that its own checks refuse. Read the
 * platform, never the files of another core.
 */

export type NameHolder = 'account' | 'core' | 'dns-name';
export type HeldName = { name: string; heldBy: NameHolder };

type Sources = {
  usernameExistsOnPlatform: (username: string) => Promise<boolean>;
  getAllCoreInfos: () => Promise<Array<{ id?: unknown; dnsNames?: unknown; staticNames?: unknown } | null>>;
  getAllDnsRecords: () => Promise<Array<{ subdomain?: unknown } | null>>;
};

function lowerStrings (list: unknown): string[] {
  return Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string' && v !== '').map((v) => v.toLowerCase()) : [];
}

/** The names of `names` something of the platform holds, with what holds each (the first found). */
export async function heldSiteNames (names: readonly string[], sources: Sources): Promise<HeldName[]> {
  if (names.length === 0) return [];
  const coreIds = new Set<string>();
  const dnsNames = new Set<string>();
  for (const info of await sources.getAllCoreInfos()) {
    if (info == null) continue;
    if (typeof info.id === 'string') coreIds.add(info.id.toLowerCase());
    for (const n of [...lowerStrings(info.dnsNames), ...lowerStrings(info.staticNames)]) dnsNames.add(n);
  }
  for (const row of await sources.getAllDnsRecords()) {
    if (typeof row?.subdomain === 'string') dnsNames.add(row.subdomain.toLowerCase());
  }
  const out: HeldName[] = [];
  for (const name of names) {
    const lower = name.toLowerCase();
    if (coreIds.has(lower)) out.push({ name, heldBy: 'core' });
    else if (dnsNames.has(lower)) out.push({ name, heldBy: 'dns-name' });
    else if (await sources.usernameExistsOnPlatform(lower)) out.push({ name, heldBy: 'account' });
  }
  return out;
}

const HOLDER_TEXT: Record<NameHolder, string> = {
  account: 'an account',
  core: 'a core id',
  'dns-name': 'a name the platform answers (a static DNS entry, an OAuth issuer label or a DNS record)'
};

/** The text of a refusal. */
export function heldSiteNamesMessage (held: readonly HeldName[]): string {
  return 'A hosted site would take a name the platform already uses: ' +
    held.map((h) => `"${h.name}" (${HOLDER_TEXT[h.heldBy]})`).join(', ') +
    ': pick another site name, or rename the account first.';
}
