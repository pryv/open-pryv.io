/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Types for the part of `pg` (no published types here) used by files that
// `import` it: the pool constructor. Files cast the instance to the
// structural pool shape they use.
declare module 'pg' {
  interface PoolConstructor {
    new (config: Record<string, unknown>): unknown;
  }
  const pg: { Pool: PoolConstructor };
  export default pg;
}
