/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * AccessesStorage: what the accesses collection carries beyond the common
 * `UserStorage` contract for the account limits.
 */

import type { HeldExceptions, SizeFigure, UserOrId } from '../_shared/types.ts';

export interface AccessesStorage {
  /**
   * App and shared accesses the account holds (no deletion record, no history
   * version; expired ones count) but those `except` describes, counted up to
   * `max` + 1. A failed count rejects (never a figure that would let the
   * account past its quota).
   */
  countHeld (userOrUserId: UserOrId, max: number, except: HeldExceptions): Promise<number>;
  /** Permission entries of the live accesses (no deletion record, no version): how many hold more than `cap`, and the most held. */
  permissionCounts (userOrUserId: UserOrId, cap: number): Promise<SizeFigure>;
}

const REQUIRED_METHODS: string[] = [
  'countHeld',
  'permissionCounts'
];

function validateAccessesStorage (instance: unknown): AccessesStorage {
  const obj = instance as Record<string, unknown>;
  for (const method of REQUIRED_METHODS) {
    if (typeof obj[method] !== 'function') {
      throw new Error(`AccessesStorage implementation missing method: ${method}`);
    }
  }
  return obj as unknown as AccessesStorage;
}

export { validateAccessesStorage, REQUIRED_METHODS };
