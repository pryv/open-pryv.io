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
 * compare-and-set update with a trail entry (`reason: request`).
 */

import type { PlatformDB } from '../../../../storages/interfaces/platformStorage/PlatformDB.ts';
import { parsePublisher, PREFIX_PUBLISHER } from '../clientValidation.ts';
import type { PublisherRecord, PublisherStatus, PublisherLogEntry, PublisherAgreement } from '../clientValidation.ts';
import { localizedTextProblem, MAX_STATUS_LOG } from '../clientRegistry.ts';
import { updatePlatformKv } from 'business/src/admin/store.ts';
import type { AdminStore } from 'business/src/admin/store.ts';
import { developerTerms, developerPolicy, developerLimits } from './config.ts';
import type { DeveloperTerms, DeveloperPolicy, DeveloperLimits } from './config.ts';
import { assertAvailable, actorTag } from './apps.ts';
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
  return { publisher: view(row), terms: developerTerms(deps.config), policy: developerPolicy(deps.config), limits: developerLimits(deps.config) };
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
  const agreement: PublisherAgreement | null = terms != null ? { version: terms.version, acceptedAt: now } : null;
  const done = await updatePlatformKv(deps.platform as unknown as AdminStore, PREFIX_PUBLISHER + actor.userId, (raw) => {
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
    const next: PublisherRecord = { status };
    const name = displayName ?? before?.displayName;
    if (name != null) next.displayName = name;
    if (before?.regions != null) next.regions = before.regions;
    const kept = agreement ?? before?.agreement;
    if (kept != null) next.agreement = kept;
    const entry: PublisherLogEntry = { at: now, by: actorTag(actor), from: before?.status ?? 'absent', to: status, reason: 'request' };
    next.statusLog = [...(before?.statusLog ?? []), entry].slice(-MAX_STATUS_LOG);
    next.updatedAt = now;
    return { next: JSON.stringify(next), result: next };
  });
  return { ...answer(deps, done!.result), agreement };
}
