/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * AccessesStorage: what the accesses collection carries beyond the common
 * `UserStorage` contract: the account limits, and the versioned update.
 *
 * Engines also have `snapshotHead` (the history row alone) and `findHistory`;
 * they are not part of this contract.
 */

import type { Callback, HeldExceptions, SizeFigure, UserOrId } from '../_shared/types.ts';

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
  /**
   * The versioned update of a live access: the row as it stands is copied to
   * a history row (its own id, `headId` the access's) and updated with
   * `update` (which carries the new `serial` and the modification stamps),
   * both or neither, in one transaction, only while the access is at
   * `serial` (null: never updated). Answers the updated row, or null with
   * nothing written: no such live access, or another serial.
   */
  updateVersioned (userOrUserId: UserOrId, target: { id: string, serial: number | null }, update: Record<string, unknown>, callback: Callback<Record<string, unknown> | null>): void;
}

const REQUIRED_METHODS: string[] = [
  'countHeld',
  'permissionCounts',
  'updateVersioned'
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
