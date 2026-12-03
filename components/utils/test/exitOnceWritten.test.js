/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert';

const HELPER = fileURLToPath(new URL('../src/exitOnceWritten.ts', import.meta.url));

/** A tool printing `size` characters on `stream`, then exiting 3; `reader` is the shell command reading it. */
function run (size, reader, stream = 'stdout') {
  const script = `const { exitOnceWritten } = require(process.argv[1]);
    process.${stream}.write('x'.repeat(${size}));
    setInterval(() => {}, 1000);
    (async () => { await exitOnceWritten(3); process.stdout.write('never'); })();`;
  const redirect = stream === 'stderr' ? '2>&1 >/dev/null' : '';
  return spawnSync('sh', ['-c', `{ node -e "$0" "$1" ${redirect}; echo "status $?" >&3; } | (${reader})`, script, HELPER], {
    encoding: 'utf8', timeout: 30000, maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'pipe', 'pipe']
  });
}

describe('[EXOW] exitOnceWritten', function () {
  this.timeout(40000);

  for (const stream of ['stdout', 'stderr']) {
    it(`[EXO${stream === 'stdout' ? 1 : 2}] an output on ${stream} longer than a pipe holds reaches a slow reader whole, and the status is kept`, () => {
      const res = run(1000000, 'sleep 1; wc -c', stream);
      assert.strictEqual(Number(res.stdout.trim()), 1000000);
      assert.strictEqual(res.output[3], 'status 3\n');
    });
  }

  it('[EXO3] a reader that goes away ends the tool', () => {
    const res = run(1000000, 'head -c 10');
    assert.strictEqual(res.error, undefined);
    assert.strictEqual(res.stdout, 'xxxxxxxxxx');
    assert.strictEqual(res.output[3], 'status 3\n');
  });
});
