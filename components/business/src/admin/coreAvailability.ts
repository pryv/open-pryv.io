/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Whether a core accepts new accounts, as its core-info row (platform store)
 * records it. Three fields:
 *
 * - `available`: the effective bit every reader reads (registration, `/reg/hostings`,
 *   the cores list);
 * - `availableFile: false`: the core's files say `core.available: false`
 *   (written by the core at each start); the files are the floor: an
 *   administrator cannot open such a core;
 * - `closed: { at, by }`: an administrator closed the core
 *   (`system.cores.setAvailability`), carried over the core's restarts.
 *
 * `available = availableFile !== false && closed == null`, once the core
 * joined (a pre-registered core stays closed until its own start writes its
 * row, after its rqlited joined the cluster: the join acknowledgement does
 * not open it).
 */

export type CoreClosure = { at: number; by: string };
type Row = { available?: unknown; availableFile?: unknown; closed?: unknown; release?: unknown } | null | undefined;

/** The row's closure by an administrator, or null; a closure of another shape stays a closure (fail closed). */
export function closedOf (row: Row): CoreClosure | null {
  const c = row?.closed as { at?: unknown; by?: unknown } | false | null | undefined;
  if (c == null || c === false) return null;
  const at = typeof c === 'object' && typeof c.at === 'number' && Number.isFinite(c.at) ? c.at : 0;
  const by = typeof c === 'object' && typeof c.by === 'string' && c.by !== '' && c.by.length <= 200 ? c.by : 'unknown';
  return { at, by };
}

/** Whether the core's files close it (`core.available: false`, recorded by the core at its start). */
export function closedInFiles (row: Row): boolean {
  return row?.availableFile === false;
}

/** Whether the core joined (a core writes its release at each start; a pre-registered row has none). */
export function joined (row: Row): boolean {
  return typeof row?.release === 'string' && row.release !== '';
}

/** The effective bit from the two causes of a closure (the files, an administrator). */
export function availableFrom (row: Row): boolean {
  return !closedInFiles(row) && closedOf(row) == null;
}
