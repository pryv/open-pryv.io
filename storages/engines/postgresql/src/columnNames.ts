/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Column names built from the keys of an object.
 *
 * Several write paths, the restore of a backup above all, turn the keys of an
 * item into the column list of an INSERT. A key cannot be bound as a parameter
 * the way a value is: it ends up in the SQL text. So a key read from a backup
 * file must never reach that text unchecked, or a crafted backup runs its own
 * SQL at restore.
 *
 * Every column of this engine's schema is a lowercase snake_case identifier.
 * Anything else is refused before the statement is built, with an error that
 * names the offending key (truncated); the caller writes nothing for the item.
 */

const COLUMN_NAME = /^[a-z_][a-z0-9_]*$/;
const SHOWN_KEY_MAX = 40;
const INVALID_COLUMN_NAME = 'invalid-column-name';

/**
 * `column` when it is a plain identifier, else throws.
 * @param column the column the key maps to
 * @param key the key as found on the item, named in the error
 * @param context what was being written, for the error (e.g. "streams import")
 */
function checkedColumn (column: string, key: string, context: string): string {
  if (typeof column === 'string' && COLUMN_NAME.test(column)) return column;
  const k = String(key);
  const shown = k.length > SHOWN_KEY_MAX ? k.slice(0, SHOWN_KEY_MAX) + '...' : k;
  throw Object.assign(
    new Error(`${context}: refused field ${JSON.stringify(shown)}: not a valid column name; nothing written for this item`),
    { code: INVALID_COLUMN_NAME, key: shown }
  );
}

export { checkedColumn, INVALID_COLUMN_NAME };
