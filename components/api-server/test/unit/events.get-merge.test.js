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
// `taken` counts the events read out of it (by the merge).
function endlessSource (label, start) {
  let i = 0;
  const s = new Readable({
    objectMode: true,
    read () {
      this.push({ id: label + i, time: start - i });
      i++;
    }
  });
  s.taken = 0;
  const read = s.read;
  s.read = function (...args) {
    const event = read.apply(this, args);
    if (event !== null) s.taken++;
    return event;
  };
  return s;
}

// A source that holds no event and never ends by itself.
function idleSource () {
  return new Readable({ objectMode: true, read () {} });
}

async function collect (stream) {
  const out = [];
  for await (const event of stream) out.push(event);
  return out;
}

function ids (events) {
  return events.map((e) => e.id);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Fails instead of hanging: a merged stream that neither ends nor fails is
// the bug some of these tests lock.
function withTimeout (promise, ms = 500) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('timed out after ' + ms + ' ms: the merged stream neither ended nor failed')), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

const isUnexpected = (err) => err?.id === 'unexpected-error';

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
    assert.deepStrictEqual(await collect(mergeSortedStreams([source('a', []), source('b', [])], -1, 0, 5)), [], 'only empty sources');
    assert.deepStrictEqual(await collect(mergeSortedStreams([], -1, 0, null)), [], 'no source');
    assert.deepStrictEqual(ids(await collect(mergeSortedStreams([source('a', [3, 2, 1])], -1, 1, null))), ['a1', 'a2'], 'a single source with skip');
    assert.deepStrictEqual(ids(await collect(mergeSortedStreams([source('a', []), source('b', [9, 8]), source('c', [])], -1, 0, null))), ['b0', 'b1'], 'one source among empty ones');
    const many = [];
    for (let i = 0; i < 100; i++) many.push(1000 - i);
    const merged = await collect(mergeSortedStreams([source('a', many), source('b', many.map((t) => t - 0.5))], -1, 0, null));
    assert.strictEqual(merged.length, 200, 'no limit: every event, past the stream buffers');
  });

  it('[XS13] releases the sources as soon as the limit is reached, even when the consumer is not reading', async () => {
    const endless1 = endlessSource('x', 100);
    const endless2 = endlessSource('y', 99.5);
    // 16 = the object-mode buffer size: the last push fills the buffer
    const merged = mergeSortedStreams([endless1, endless2], -1, 0, 16);
    merged.read(0); // one pull, then the consumer stays idle
    await tick();
    assert.strictEqual(merged.readableLength, 16, 'the 16 events are buffered, none read yet');
    assert.strictEqual(endless1.destroyed, true, 'first source released without a further pull');
    assert.strictEqual(endless2.destroyed, true, 'second source released without a further pull');
    const events = await withTimeout(collect(merged));
    assert.strictEqual(events.length, 16);
  });

  it('[XS14] reads the sources only as the merged stream is pulled', async () => {
    const idle1 = endlessSource('x', 100);
    const idle2 = endlessSource('y', 99.5);
    const idleMerged = mergeSortedStreams([idle1, idle2], -1, 0, null);
    await tick();
    await tick();
    assert.strictEqual(idle1.taken + idle2.taken, 0, 'nothing read while nobody pulls');
    idleMerged.destroy();

    const x = endlessSource('x', 100);
    const y = endlessSource('y', 99.5);
    const events = await withTimeout(collect(mergeSortedStreams([x, y], -1, 2, 3)));
    assert.strictEqual(events.length, 3);
    // skip + limit events passed over or on, plus at most one head per other source
    assert.ok(x.taken + y.taken <= 2 + 3 + 1, 'read ' + (x.taken + y.taken) + ' events for skip 2 + limit 3');

    const a = endlessSource('a', 100);
    const b = endlessSource('b', 99.5);
    const unlimited = mergeSortedStreams([a, b], -1, 0, null);
    unlimited.read(0);
    await tick();
    // one buffer of the merged stream (16), plus one head per source
    assert.ok(a.taken + b.taken <= 16 + 2, 'no limit, one pull: read ' + (a.taken + b.taken));
    unlimited.destroy();
  });

  it('[XS15] a source that failed before the merge was built fails the merged stream with its error and destroys the others', async () => {
    const boom = new Error('store failed early');
    const failed = idleSource();
    failed.on('error', () => {}); // as the store pipeline does
    failed.destroy(boom);
    await tick();
    const healthy = endlessSource('x', 100);
    const merged = mergeSortedStreams([failed, healthy], -1, 0, null);
    await assert.rejects(withTimeout(collect(merged)), (err) => err === boom);
    assert.strictEqual(healthy.destroyed, true, 'the other source destroyed');
  });

  it('[XS16] a source closed (no error) before the merge was built fails the merged stream and destroys the others', async () => {
    const closed = idleSource();
    closed.destroy();
    await tick();
    const healthy = endlessSource('x', 100);
    const merged = mergeSortedStreams([healthy, closed], -1, 0, null);
    await assert.rejects(withTimeout(collect(merged)), isUnexpected);
    assert.strictEqual(healthy.destroyed, true, 'the other source destroyed');
  });

  it('[XS17] a source closing before its end without an error fails the merged stream and destroys the others', async () => {
    let sent = 0;
    const closing = new Readable({
      objectMode: true,
      read () {
        if (sent < 2) {
          this.push({ id: 'c' + sent, time: 100 - sent * 10 });
          sent++;
        } else {
          this.destroy();
        }
      }
    });
    const other = endlessSource('x', 200);
    const merged = mergeSortedStreams([other, closing], -1, 0, null);
    await assert.rejects(withTimeout(collect(merged)), isUnexpected);
    assert.strictEqual(other.destroyed, true, 'the other source destroyed');
  });

  it('[XS18] an event without a numeric time fails the merged stream and destroys the others', async () => {
    for (const bad of [{ id: 'n0' }, { id: 'n0', time: '12' }, { id: 'n0', time: NaN }]) {
      const other = source('x', [300, 200, 100]);
      const merged = mergeSortedStreams([other, Readable.from([bad])], -1, 0, null);
      await assert.rejects(withTimeout(collect(merged)), isUnexpected, 'time: ' + String(bad.time));
      assert.strictEqual(other.destroyed, true, 'the other source destroyed, time: ' + String(bad.time));
    }
  });

  it('[XS19] two sources failing give exactly one error, the first', async () => {
    const first = new Error('first');
    const second = new Error('second');
    const a = idleSource();
    const b = idleSource();
    const merged = mergeSortedStreams([a, b], -1, 0, null);
    const seen = [];
    merged.on('error', (err) => seen.push(err));
    merged.read(0);
    await tick();
    a.destroy(first);
    b.destroy(second);
    await tick();
    await tick();
    assert.deepStrictEqual(seen, [first]);
  });
});
