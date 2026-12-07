/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The developer API: the publisher row of an account (`dev-publisher/<userId>`,
 * written by the reviewers' decisions, see `clientValidation.decidePublisher`),
 * as the account reads it and asks for a validation.
 *
 * `request` sets the row to `pending` (a row `none`, `pending` or absent) or
 * keeps it `validated`, records the developer terms accepted (their current
 * version, `oauth.developerTerms`) and, while the publisher is not validated,
 * the name it asks to be shown under. Refused for a suspended publisher. A
 * compare-and-set update with a trail entry (`reason: request`; at most 10
 * of them are kept, the oldest dropped first rather than a reviewer's
 * decision; a trail past 50 entries then drops its oldest). A request
 * that changes nothing (same status, name and terms version) writes
 * nothing; at most MAX_PUBLISHER_REQUESTS_PER_DAY a day change the row
 * (`too-many-requests`). The acceptance of the terms is recorded when a
 * version not accepted yet is accepted (`agreement`, else null).
 *
 * Both answer, besides the row, the settings a developer works with: the
 * terms, the policy, the limits and the audiences an application may list
 * (platform-wide, non-secret; read at each call).
 */

import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { parsePublisher, appendPublisherLog, PREFIX_PUBLISHER } from '../clientValidation.ts';
import type { PublisherRecord, PublisherStatus, PublisherLogEntry, PublisherAgreement } from '../clientValidation.ts';
import { localizedTextProblem } from '../clientRegistry.ts';
import { updatePlatformKv } from 'business/src/admin/store.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import { developerTerms, developerPolicy, developerLimits, developerAudiences } from './config.ts';
import type { DeveloperTerms, DeveloperPolicy, DeveloperLimits } from './config.ts';
import { assertAvailable, actorTag, PREFIX_REQUESTS, MAX_PUBLISHER_REQUESTS_PER_DAY, DAY_MS } from './apps.ts';
import type { DeveloperActor } from './apps.ts';
import { DeveloperError } from './errors.ts';

type ConfigReader = { get: (key: string) => unknown };
type Deps = { platform: PlatformDB; config: ConfigReader; now?: () => number };

/** A publisher row as its account sees it (the reviewers' ids left out). */
export type PublisherView = {
  status: PublisherStatus;
  displayName?: string;
  regions?: string[];
  agreement?: PublisherAgreement;
  decisions: Array<{ at: number; from: string; to: string; reason: string }>;
};

export type PublisherAnswer = {
  publisher: PublisherView;
  terms: DeveloperTerms | null;
  policy: DeveloperPolicy;
  limits: DeveloperLimits;
  /** The audiences an application may list (`oauth.clientRegistration.audiences`, as written; empty or invalid: none). */
  audiences: string[];
};

function view (row: PublisherRecord | null): PublisherView {
  if (row == null) return { status: 'none', decisions: [] };
  return {
    status: row.status,
    ...(row.displayName != null ? { displayName: row.displayName } : {}),
    ...(row.regions != null ? { regions: row.regions } : {}),
    ...(row.agreement != null ? { agreement: row.agreement } : {}),
    decisions: (row.statusLog ?? []).map((e) => ({ at: e.at, from: e.from, to: e.to, reason: e.reason })),
  };
}

async function readRow (platform: PlatformDB, userId: string): Promise<PublisherRecord | null> {
  const raw = await platform.getPlatformKv(PREFIX_PUBLISHER + userId);
  const row = parsePublisher(raw);
  if (raw != null && row == null) {
    throw new DeveloperError('publisher-row-unreadable', 'The publisher row of this account cannot be read: a reviewer must set it again.');
  }
  return row;
}

function answer (deps: Deps, row: PublisherRecord | null): PublisherAnswer {
  return {
    publisher: view(row),
    terms: developerTerms(deps.config),
    policy: developerPolicy(deps.config),
    limits: developerLimits(deps.config),
    audiences: developerAudiences(deps.config),
  };
}

export async function getPublisherOf (deps: Deps, actor: DeveloperActor): Promise<PublisherAnswer> {
  assertAvailable(deps.config);
  return answer(deps, await readRow(deps.platform, actor.userId));
}

export type RequestParams = { displayName?: unknown; termsVersion?: unknown };
export type RequestOutcome = PublisherAnswer & { agreement: PublisherAgreement | null };

export async function requestPublisher (deps: Deps, actor: DeveloperActor, params: RequestParams): Promise<RequestOutcome> {
  assertAvailable(deps.config);
  const terms = developerTerms(deps.config);
  if (terms != null && params.termsVersion !== terms.version) {
    throw new DeveloperError('developer-terms-version-mismatch', 'The developer terms in force are version ' + terms.version +
      ': read them and send that version as termsVersion.', { url: terms.url, version: terms.version });
  }
  if (params.displayName != null) {
    const problem = typeof params.displayName === 'string' ? localizedTextProblem(params.displayName, 128, false) : 'must be a text';
    if (problem != null) throw new DeveloperError('invalid-parameters', 'displayName ' + problem);
  }
  const displayName = params.displayName as string | undefined;
  const now = deps.now != null ? deps.now() : Date.now();
  const key = PREFIX_PUBLISHER + actor.userId;
  const counter = PREFIX_REQUESTS + actor.userId;
  // A new acceptance is recorded only for a version not accepted yet.
  let agreement: PublisherAgreement | null = null;
  let counted = false;
  let done: { result: PublisherRecord; before: string | null; after: string | null } | null;
  try {
    done = await updatePlatformKv(deps.platform as unknown as AdminStore, key, async (raw) => {
      const before = parsePublisher(raw);
      if (raw != null && before == null) {
        throw new DeveloperError('publisher-row-unreadable', 'The publisher row of this account cannot be read: a reviewer must set it again.');
      }
      if (before?.status === 'suspended') throw new DeveloperError('publisher-suspended', 'This publisher is suspended on this platform.');
      const validated = before?.status === 'validated';
      if (validated && displayName != null && displayName !== before.displayName) {
        throw new DeveloperError('publisher-name-locked', 'The name of a validated publisher is changed by a reviewer only.');
      }
      const status: PublisherStatus = validated ? 'validated' : 'pending';
      const name = displayName ?? before?.displayName;
      const newVersion = terms != null && before?.agreement?.version !== terms.version;
      agreement = newVersion ? { version: terms!.version, acceptedAt: now } : null;
      // Nothing to change (same status, name and terms): nothing written, nothing counted.
      if (before != null && before.status === status && before.displayName === name && !newVersion) {
        return { next: raw, result: before };
      }
      if (!counted) {
        const refusedUntil = await deps.platform.bumpWindowedCounter(counter, MAX_PUBLISHER_REQUESTS_PER_DAY, DAY_MS, now);
        if (refusedUntil != null) {
          throw new DeveloperError('too-many-requests', `This account sent ${MAX_PUBLISHER_REQUESTS_PER_DAY} publisher requests in a day, the most it may.`,
            { limit: MAX_PUBLISHER_REQUESTS_PER_DAY, retryAfterSeconds: Math.max(1, Math.ceil((refusedUntil - now) / 1000)) });
        }
        counted = true;
      }
      const next: PublisherRecord = { status };
      if (name != null) next.displayName = name;
      if (before?.regions != null) next.regions = before.regions;
      const kept = agreement ?? before?.agreement;
      if (kept != null) next.agreement = kept;
      const entry: PublisherLogEntry = { at: now, by: actorTag(actor), from: before?.status ?? 'absent', to: status, reason: 'request' };
      // Past 10 requests, the oldest request leaves the trail, not a reviewer's decision.
      next.statusLog = appendPublisherLog(before?.statusLog, entry);
      next.updatedAt = now;
      return { next: JSON.stringify(next), result: next };
    });
  } catch (err) {
    if (counted) await deps.platform.releaseWindowedCounter(counter).catch(() => {});
    throw err;
  }
  if (counted && done!.before === done!.after) await deps.platform.releaseWindowedCounter(counter).catch(() => {});
  return { ...answer(deps, done!.result), agreement };
}
