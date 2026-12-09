/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * A lifetime given to a storage (milliseconds): a number, or a function read
 * at each use, so a value held in the platform store (loaded after the
 * storages start) applies at once. The engines know nothing of the
 * configuration: the function comes from `components/storage`.
 */
export type MaxAgeOption = number | (() => unknown);

/**
 * The lifetime in force: the option's value when it is a positive finite
 * number, else `fallback` (a missing, zero, negative or non-numeric value
 * reads as the default, as the stored number always did).
 */
export function resolveMaxAge (option: MaxAgeOption | null | undefined, fallback: number): number {
  let value: unknown = option;
  if (typeof option === 'function') {
    try {
      value = option();
    } catch {
      value = undefined;
    }
  }
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}
