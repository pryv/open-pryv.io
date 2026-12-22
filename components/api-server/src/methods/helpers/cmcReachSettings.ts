/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The relationship reach settings of this core (`cmc:reach:*`), read at each
 * call so a configuration change applies without a restart. A value that is
 * not a positive number falls back to its default; `minTtl <= defaultTtl <=
 * maxTtl` is kept by clamping.
 */

import type { ConfigLike } from '@pryv/boiler';
import * as C from 'cmc/src/constants.ts';

type ReachSettings = {
  enabled: boolean;
  sameCoreOnly: boolean;
  minTtl: number;
  defaultTtl: number;
  maxTtl: number;
  ratePerMinute: number;
  mintBurst: number;
  askRatePerMinute: number;
  askBurst: number;
  inFlightWaitMs: number;
  maxLivePerGrant: number;
};

function positiveOr (v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

function positiveIntegerOr (v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback;
}

function cmcReachSettings (config: ConfigLike): ReachSettings {
  const D = C.REACH_CONFIG_DEFAULTS;
  const get = (k: string): unknown => config.get('cmc:reach:' + k);
  const maxTtl = positiveOr(get('maxTtl'), D.maxTtl);
  const minTtl = Math.min(positiveOr(get('minTtl'), D.minTtl), maxTtl);
  const defaultTtl = Math.min(Math.max(positiveOr(get('defaultTtl'), D.defaultTtl), minTtl), maxTtl);
  return {
    enabled: get('enabled') === true,
    // Fails closed: only an explicit false lifts it.
    sameCoreOnly: get('sameCoreOnly') !== false,
    minTtl,
    defaultTtl,
    maxTtl,
    ratePerMinute: positiveOr(get('ratePerMinute'), D.ratePerMinute),
    mintBurst: positiveOr(get('mintBurst'), D.mintBurst),
    askRatePerMinute: positiveOr(get('askRatePerMinute'), D.askRatePerMinute),
    askBurst: positiveOr(get('askBurst'), D.askBurst),
    inFlightWaitMs: positiveOr(get('inFlightWaitMs'), D.inFlightWaitMs),
    // Accepting side: live reach accesses one consent grant may hold.
    maxLivePerGrant: positiveIntegerOr(get('maxLivePerGrant'), D.maxLivePerGrant),
  };
}

export { cmcReachSettings };
export type { ReachSettings };
