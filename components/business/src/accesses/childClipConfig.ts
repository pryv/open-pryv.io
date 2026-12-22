/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The setting `accesses.childClip` (`off` | `enforce`): whether shared
 * accesses are limited to their managing access when they are used (see
 * `managingAccess.ts`). Pure module (no I/O), read by the configuration check
 * too.
 */

/**
 * Whether the setting is on for this core. `off` (the default; also the
 * boolean a YAML 1.1 reader makes of an unquoted `off`) or unset keeps shared
 * accesses unlimited; any other value counts as `enforce` (the stricter
 * reading), and the configuration check warns about it.
 */
export function childClipEnforced (config: { get (key: string): unknown }): boolean {
  return !isOff(config.get('accesses:childClip'));
}

function isOff (value: unknown): boolean {
  return value == null || value === 'off' || value === false;
}

/** The configuration check's warning for a value other than `off` or `enforce`, or null. */
export function childClipProblem (value: unknown): string | null {
  if (isOff(value) || value === 'enforce') return null;
  return "'accesses.childClip' must be 'off' or 'enforce': as it is, it counts as 'enforce' " +
    '(shared accesses are limited to what their managing access holds when they are used).';
}
