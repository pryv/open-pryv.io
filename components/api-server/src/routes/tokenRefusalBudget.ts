/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The bound on the platform-trail records of refused script tokens
 * (`admin.token.refused`): a known token refused again and again (revoked,
 * expired, sent to a core that takes none) must not fill the trail at request
 * rate. One record per token id and reason per window (60 s) in each API
 * process; the next record of that pair carries `suppressed`: how many
 * refusals of it went unrecorded since the previous one. The answer stays 404
 * and every refusal keeps its log line.
 *
 * At most MAX_KEYS pairs are tracked; past it, a new pair is not recorded
 * (its refusals stay in the log) until windows expire.
 */

export const REFUSAL_WINDOW_MS = 60 * 1000;
export const MAX_KEYS = 10000;

type Entry = { windowEndsAt: number; suppressed: number };

export type RefusalTake = { record: boolean; suppressed: number };

export type RefusalBudget = { take (key: string, now: number): RefusalTake; size (): number };

export function createRefusalBudget (opts: { windowMs: () => number; maxKeys: number }): RefusalBudget {
  const entries = new Map<string, Entry>();
  return {
    take (key: string, now: number): RefusalTake {
      const windowMs = opts.windowMs();
      const entry = entries.get(key);
      if (entry != null && entry.windowEndsAt > now) {
        entry.suppressed++;
        return { record: false, suppressed: 0 };
      }
      const suppressed = entry?.suppressed ?? 0;
      if (entry == null && entries.size >= opts.maxKeys) {
        for (const [k, e] of entries) if (e.windowEndsAt <= now) entries.delete(k);
        if (entries.size >= opts.maxKeys) return { record: false, suppressed: 0 };
      }
      if (windowMs > 0) entries.set(key, { windowEndsAt: now + windowMs, suppressed: 0 });
      else entries.delete(key);
      return { record: true, suppressed };
    },
    size (): number {
      return entries.size;
    }
  };
}

let windowForTests: number | null = null;

/** Tests only (NODE_ENV=test): the window of the process's budget (0: every refusal recorded); null puts the default back. */
export function setTokenRefusalWindowForTests (ms: number | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('setTokenRefusalWindowForTests: tests only');
  windowForTests = ms;
}

/** The budget of this process, shared by the /system gate's hook. */
export const tokenRefusalBudget: RefusalBudget = createRefusalBudget({
  windowMs: () => windowForTests ?? REFUSAL_WINDOW_MS,
  maxKeys: MAX_KEYS
});
