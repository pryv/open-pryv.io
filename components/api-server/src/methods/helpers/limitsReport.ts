/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * What the accounts of this core hold against the account limits
 * (`bin/admin.js limits report`): per account the three quota figures, and how
 * many stored items are larger than each size limit, with the largest value.
 * Read-only; usernames and counts only, never content.
 *
 * Sizes are those of the stored form: on PostgreSQL the `jsonb` text form,
 * which has a space after `:` and `,`, so an item listed just above a limit
 * may in fact fit (an upper bound). A private profile set is measured with the
 * keys only the server writes, which the limit leaves out: an upper bound too.
 */

import { getMall } from 'mall';
import { getStorageLayer } from 'storage';
import { runMaintenance } from 'storages';
import { getUsersRepository } from 'business/src/users/index.ts';
import { ACCOUNT_LIMIT_KEYS, readAccountLimits } from 'business/src/limits/accountLimits.ts';
import type { AccountLimits } from 'business/src/limits/accountLimits.ts';
import type { HeldExceptions, SizeFigure } from 'storages/interfaces/_shared/types.ts';
import { NOT_HELD, QUOTA_KINDS, QUOTA_LIMIT } from './accountQuotas.ts';
import type { QuotaKind } from './accountQuotas.ts';

/** The size limit each figure is compared with. */
const SIZE_LIMITS = Object.freeze({
  eventContent: 'maxContentBytes',
  eventClientData: 'maxClientDataBytes',
  eventDescription: 'maxDescriptionBytes',
  eventAttachments: 'maxAttachments',
  streamClientData: 'maxClientDataBytes',
  accessClientData: 'maxClientDataBytes',
  profileSet: 'maxClientDataBytes',
  accessPermissions: 'maxPermissions'
} as const satisfies Record<string, keyof AccountLimits>);
type SizeName = keyof typeof SIZE_LIMITS;
const SIZE_NAMES = Object.freeze(Object.keys(SIZE_LIMITS) as SizeName[]);

type AccountReport = {
  userId: string;
  username: string;
  usage: Record<QuotaKind, number>;
  sizes: Record<SizeName, SizeFigure>;
  /** The quotas this account is at or above. */
  full: QuotaKind[];
};
type LimitsReport = {
  limits: Record<string, number>;
  accounts: AccountReport[];
  failed: Array<{ userId: string; username: string; error: string }>;
  totals: { accounts: number; full: number; over: Record<SizeName, { accounts: number; items: number; max: number }> };
};

/** Larger than any account holds: a count that does not stop early. */
const NO_BOUND = 2147483646;
/** Size limit 0 = off: nothing is over it. */
const bound = (cap: number): number => (cap > 0 ? cap : NO_BOUND);

type SizedAccesses = {
  countHeld: (userId: string, max: number, except: HeldExceptions) => Promise<number>;
  fieldSizes: (userId: string, field: string, cap: number) => Promise<SizeFigure>;
  permissionCounts: (userId: string, cap: number) => Promise<SizeFigure>;
};
type SizedCollection = Pick<SizedAccesses, 'fieldSizes'>;

async function accountReport (user: { id: string; username: string }, limits: AccountLimits): Promise<AccountReport> {
  const mall = await getMall();
  const storageLayer = await getStorageLayer();
  const accesses = storageLayer.accesses as unknown as SizedAccesses;
  const streams = storageLayer.streams as unknown as SizedCollection;
  const profile = storageLayer.profile as unknown as SizedCollection;
  const held = await mall.localUsage(user.id, { maxEvents: NO_BOUND, attachmentBytes: true });
  const usage = {
    events: held.events ?? 0,
    attachmentBytes: held.attachmentBytes ?? 0,
    accesses: await accesses.countHeld(user.id, NO_BOUND, NOT_HELD)
  };
  const events = await mall.localSizes(user.id, {
    content: bound(limits.maxContentBytes),
    clientData: bound(limits.maxClientDataBytes),
    description: bound(limits.maxDescriptionBytes),
    attachments: bound(limits.maxAttachments)
  });
  const clientDataCap = bound(limits.maxClientDataBytes);
  const sizes: Record<SizeName, SizeFigure> = {
    eventContent: events.content,
    eventClientData: events.clientData,
    eventDescription: events.description,
    eventAttachments: events.attachments,
    streamClientData: await streams.fieldSizes(user.id, 'clientData', clientDataCap),
    accessClientData: await accesses.fieldSizes(user.id, 'clientData', clientDataCap),
    profileSet: await profile.fieldSizes(user.id, 'data', clientDataCap),
    accessPermissions: await accesses.permissionCounts(user.id, bound(limits.maxPermissions))
  };
  const full = QUOTA_KINDS.filter((kind) => limits[QUOTA_LIMIT[kind]] > 0 && usage[kind] >= limits[QUOTA_LIMIT[kind]]);
  return { userId: user.id, username: user.username, usage, sizes, full };
}

/**
 * The report on `accounts` (every account of this core when null), under
 * `limits`. One account after the other, without the request time limits; an
 * account that cannot be read is listed in `failed`.
 */
async function buildLimitsReport (accounts: Array<{ id: string; username: string }> | null, limits: AccountLimits): Promise<LimitsReport> {
  return await runMaintenance(async () => {
    const users = accounts ?? await (await getUsersRepository()).getAllUsersIdAndName();
    const report: LimitsReport = {
      limits: Object.fromEntries((Object.keys(limits) as Array<keyof AccountLimits>).map((name) => [ACCOUNT_LIMIT_KEYS[name], limits[name]])),
      accounts: [],
      failed: [],
      totals: {
        accounts: users.length,
        full: 0,
        over: Object.fromEntries(SIZE_NAMES.map((name) => [name, { accounts: 0, items: 0, max: 0 }])) as LimitsReport['totals']['over']
      }
    };
    for (const user of users) {
      let account;
      try {
        account = await accountReport(user, limits);
      } catch (err: unknown) {
        report.failed.push({ userId: user.id, username: user.username, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      report.accounts.push(account);
      if (account.full.length > 0) report.totals.full++;
      for (const name of SIZE_NAMES) {
        const total = report.totals.over[name];
        if (account.sizes[name].over > 0) total.accounts++;
        total.items += account.sizes[name].over;
        total.max = Math.max(total.max, account.sizes[name].max);
      }
    }
    return report;
  });
}

/** `limits` with the `key=value` assumptions applied (`limits.` may be left out of a key). */
function assumedLimits (get: (key: string) => unknown, assumptions: readonly string[]): AccountLimits {
  const limits = readAccountLimits(get);
  const names = Object.keys(ACCOUNT_LIMIT_KEYS) as Array<keyof AccountLimits>;
  for (const assumption of assumptions) {
    const [key, value, ...rest] = assumption.split('=');
    const name = names.find((n) => ACCOUNT_LIMIT_KEYS[n] === key || ACCOUNT_LIMIT_KEYS[n] === 'limits.' + key);
    if (name == null) throw new Error(`--assume: unknown limit ${JSON.stringify(key)} (known: ${Object.values(ACCOUNT_LIMIT_KEYS).join(', ')})`);
    if (rest.length > 0 || value == null || !/^\d{1,15}$/.test(value)) throw new Error(`--assume ${key}: a whole number >= 0 is expected`);
    limits[name] = Number(value);
  }
  return limits;
}

/** The report as text lines. */
function reportLines (report: LimitsReport): string[] {
  const lines: string[] = ['Limits (0 = off): ' + Object.entries(report.limits).map(([key, value]) => `${key} ${value}`).join(', '), ''];
  for (const account of report.accounts) {
    lines.push(`${account.username}: ${account.usage.events} events, ${account.usage.attachmentBytes} bytes of attached files, ` +
      `${account.usage.accesses} app and shared accesses` + (account.full.length > 0 ? `  [at its quota: ${account.full.join(', ')}]` : ''));
    for (const name of SIZE_NAMES) {
      const figure = account.sizes[name];
      if (figure.over > 0) lines.push(`  ${name}: ${figure.over} above ${ACCOUNT_LIMIT_KEYS[SIZE_LIMITS[name]]}, largest ${figure.max}`);
    }
  }
  for (const failure of report.failed) lines.push(`${failure.username}: could not be read: ${failure.error}`);
  lines.push('', `Core: ${report.totals.accounts} account(s)`);
  for (const name of SIZE_NAMES) {
    const total = report.totals.over[name];
    lines.push(`  ${name}: ${total.items} item(s) of ${total.accounts} account(s) above ${ACCOUNT_LIMIT_KEYS[SIZE_LIMITS[name]]}, largest ${total.max}`);
  }
  lines.push(`With these values ${report.totals.full} account(s) would be refused creations.`,
    'Sizes are those of the stored form (bytes; attachments and permissions are counts): an upper bound on PostgreSQL, and for private profile sets. What is stored stays readable whatever the limits.');
  return lines;
}

export { buildLimitsReport, assumedLimits, reportLines, SIZE_LIMITS };
export type { LimitsReport };
