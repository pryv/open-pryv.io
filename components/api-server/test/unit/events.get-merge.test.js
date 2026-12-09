/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * events.get over several stores: the stores' streams, each sorted by time,
 * are merged into one sorted sequence, skip and limit applied to it.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('./test-helper');
const assert = require('node:assert');
const { Readable } = require('node:stream');
const { mergeSortedStreams } = require('../../src/methods/helpers/eventsGetUtils.ts');

// A finite source: events `<label><index>` with the given times.
function source (label, times) {
  return Readable.from(times.map((time, i) => ({ id: label + i, time })));
}

// A source that never ends by itself (descending times from `start`).
function endlessSource (label, start) {
  let i = 0;
  return new Readable({
    objectMode: true,
    read () {
      this.push({ id: label + i, time: start - i });
      i++;
    }
  });
}

async function collect (stream) {
  const out = [];
  for await (const event of stream) out.push(event);
  return out;
}

function ids (events) {
  return events.map((e) => e.id);
}

describe('[XSMQ] events.get merge of several stores', () => {
  it('[XS01] merges descending sources into one descending sequence', async () => {
    const merged = mergeSortedStreams([
      source('a', [90, 60, 30]),
      source('b', [80, 50, 20]),
      source('c', [100, 70, 10])
    ], -1, 0, null);
    const events = await collect(merged);
    assert.deepStrictEqual(events.map((e) => e.time), [100, 90, 80, 70, 60, 50, 30, 20, 10]);
    assert.deepStrictEqual(ids(events), ['c0', 'a0', 'b0', 'c1', 'a1', 'b1', 'a2', 'b2', 'c2']);
  });

  it('[XS02] merges ascending sources into one ascending sequence', async () => {
    const merged = mergeSortedStreams([
      source('a', [1, 4, 7]),
      source('b', [2, 5, 8]),
      source('c', [3, 6, 9])
    ], 1, 0, null);
    const events = await collect(merged);
    assert.deepStrictEqual(events.map((e) => e.time), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('[XS03] on a tie, the source of lower index comes first and each source keeps its order', async () => {
    const merged = mergeSortedStreams([
      source('a', [5, 5, 3]),
      source('b', [5, 4, 3]),
      source('c', [5, 3])
    ], -1, 0, null);
    const events = await collect(merged);
    assert.deepStrictEqual(ids(events), ['a0', 'a1', 'b0', 'c0', 'b1', 'a2', 'b2', 'c1']);
  });

  it('[XS04] applies skip and limit to the merged sequence, then ends and destroys the unfinished sources', async () => {
    const endless1 = endlessSource('x', 100);
    const endless2 = endlessSource('y', 99.5);
    const finite = source('f', [98.2, 1]);
    const merged = mergeSortedStreams([endless1, endless2, finite], -1, 3, 4);
    // released when the limit is reached, before the merged stream ends (not
    // only when it is destroyed after its end)
    let releasedAtEnd = null;
    merged.on('end', () => { releasedAtEnd = [endless1, endless2, finite].every((s) => s.destroyed); });
    const events = await collect(merged);
    assert.strictEqual(releasedAtEnd, true, 'sources destroyed by the time the merged stream ends');
    // merged: x0 100, y0 99.5, x1 99, y1 98.5, f0 98.2, x2 98, y2 97.5, ...
    assert.deepStrictEqual(ids(events), ['y1', 'f0', 'x2', 'y2']);
    assert.strictEqual(endless1.destroyed, true, 'first endless source destroyed');
    assert.strictEqual(endless2.destroyed, true, 'second endless source destroyed');
    assert.strictEqual(finite.destroyed, true, 'unfinished finite source destroyed');
  });

  it('[XS05] destroying the merged stream destroys every source', async () => {
    const sources = [endlessSource('x', 100), endlessSource('y', 50), endlessSource('z', 75)];
    const merged = mergeSortedStreams(sources, -1, 0, null);
    const first = await new Promise((resolve) => merged.once('readable', () => resolve(merged.read())));
    assert.strictEqual(first.id, 'x0');
    merged.destroy();
    for (const s of sources) assert.strictEqual(s.destroyed, true, 'source destroyed with the merged stream');
  });

  it('[XS06] a source failing mid-way fails the merged stream with its error and destroys the others', async () => {
    const boom = new Error('store failed');
    let sent = 0;
    const failing = new Readable({
      objectMode: true,
      read () {
        if (sent < 2) {
          this.push({ id: 'e' + sent, time: 100 - sent * 10 });
          sent++;
        } else {
          this.destroy(boom);
        }
      }
    });
    const other = endlessSource('x', 200);
    const merged = mergeSortedStreams([other, failing], -1, 0, null);
    await assert.rejects(collect(merged), (err) => err === boom);
    assert.strictEqual(other.destroyed, true, 'the other source destroyed');
  });

  it('[XS07] handles empty sources, a single source and no limit', async () => {
    assert.deepStrictEqual(await collect(mergeSortedStreams([source('a', []), source('b', [])], -1, 0, 5)), []);
    assert.deepStrictEqual(await collect(mergeSortedStreams([], -1, 0, null)), []);
    assert.deepStrictEqual(ids(await collect(mergeSortedStreams([source('a', [3, 2, 1])], -1, 1, null))), ['a1', 'a2']);
    assert.deepStrictEqual(ids(await collect(mergeSortedStreams([source('a', []), source('b', [9, 8]), source('c', [])], -1, 0, null))), ['b0', 'b1']);
    const many = [];
    for (let i = 0; i < 100; i++) many.push(1000 - i);
    const merged = await collect(mergeSortedStreams([source('a', many), source('b', many.map((t) => t - 0.5))], -1, 0, null));
    assert.strictEqual(merged.length, 200, 'no limit: every event, past the stream buffers');
  });
});
