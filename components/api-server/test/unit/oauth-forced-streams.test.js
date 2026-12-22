/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * [OFSU] `withForcedStreams`: the forced streams a session or a child keeps
 * through a meet. Each source entry hands down its streams only, as a new
 * `{ feature: 'forcedStreams', streams }` entry: nothing else of a stored
 * entry is copied, so it can only narrow.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { withForcedStreams } = require('../../src/methods/helpers/oauthSessionReconcile.ts');

/* global assert */

describe('[OFSU] withForcedStreams', () => {
  it('[OFSU1] a hybrid stored entry hands down its streams only, never its stream id or level', () => {
    const hybrid = { feature: 'forcedStreams', streams: ['c'], streamId: 'x', level: 'manage', setting: 'allowed' };
    const out = withForcedStreams([{ streamId: 'a', level: 'read' }], [hybrid]);
    assert.deepStrictEqual(out, [{ streamId: 'a', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }]);
    assert.ok(!out.some((p) => p.streamId === 'x'), 'no level handed down');
  });

  it('[OFSU2] overlaps and duplicates are added once; what the permissions already force is not added again', () => {
    const own = [{ streamId: 'a', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }];
    const grant = [{ feature: 'forcedStreams', streams: ['c', 'd', 'd'] }, { feature: 'forcedStreams', streams: ['d', 'e'] }, { feature: 'forcedStreams', streams: ['c'] }];
    const out = withForcedStreams(own, grant);
    assert.deepStrictEqual(out.filter((p) => p.feature === 'forcedStreams').map((p) => p.streams), [['c'], ['d'], ['e']]);
    // stable: the result met with the same sources again adds nothing
    assert.deepStrictEqual(withForcedStreams(out, grant), out);
    // a new array: the permissions given are not changed
    assert.deepStrictEqual(own, [{ streamId: 'a', level: 'read' }, { feature: 'forcedStreams', streams: ['c'] }]);
  });

  it('[OFSU3] non-array streams, non-string stream ids, a non-array source and other entries are ignored', () => {
    const out = withForcedStreams([], [
      { feature: 'forcedStreams', streams: 'c' },
      { feature: 'forcedStreams', streams: [1, null, 'f'] },
      { feature: 'forcedStreams' },
      { feature: 'webhooks', setting: 'forbidden', streams: ['g'] },
      null,
    ], null, undefined, 'x');
    assert.deepStrictEqual(out, [{ feature: 'forcedStreams', streams: ['f'] }]);
  });
});
