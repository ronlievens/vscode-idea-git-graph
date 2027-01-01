import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CommitWindow } from '../src/commitWindow';

test('bounded commit window restores both directions in order without losing merge edges', async t => {
  const all = Array.from({length: 50}, (_, i) => ({hash: String(i), parents: [String(i + 1), String(i + 7)]}));
  const cache = new CommitWindow<typeof all[number]>(4, 12);
  t.after(() => cache.dispose());
  const signal = new AbortController().signal;
  let rows: typeof all = [];
  for (const row of all) {
    rows.push(row);
    await cache.trim(rows, signal);
    assert.ok(rows.length <= 12);
  }
  for (const backwards of [true, false]) {
    while (backwards ? cache.offset : cache.hasNext) {
      rows = await cache.shift(rows, backwards, signal);
      assert.deepEqual(rows, all.slice(cache.offset, cache.offset + rows.length));
    }
  }
  assert.equal(rows.at(-1)?.hash, '49');
});

test('UTF-8 byte budget splits logical pages without shifting the offset', async t => {
  const cache = new CommitWindow<{ hash: string }>(4, 8, 24);
  t.after(() => cache.dispose());
  const signal = new AbortController().signal;
  const all = Array.from({ length: 12 }, (_, i) => ({ hash: '世界' + i }));
  const rows = all.slice();
  await cache.trim(rows, signal);
  assert.equal(cache.offset, 4);
  const dir = await cache['folder']!;
  const blocks = await readdir(dir);
  assert.equal(blocks.length, 4);
  for (const path of blocks) assert.ok((await stat(join(dir, path))).size <= 24);
  const earlier = await cache.shift(rows, true, signal);
  assert.deepEqual(earlier, all.slice(0, 8));
  assert.deepEqual(await cache.shift(earlier, false, signal), rows);
});

test('oversized commits and cancellation do not advance the window', async t => {
  const cache = new CommitWindow<{ hash: string }>(1, 1, 20);
  t.after(() => cache.dispose());
  const rows = [{ hash: '字'.repeat(10) }, { hash: 'b' }];
  const abort = new AbortController();
  await assert.rejects(cache.trim(rows, abort.signal), RangeError);
  abort.abort();
  await assert.rejects(cache.trim(rows, abort.signal), { name: 'AbortError' });
  assert.equal(cache.offset, 0);
  assert.equal(rows.length, 2);
});

test('hidden windows release all prefetched pages and resume in order', async t => {
  const cache = new CommitWindow<{hash: string}>(2, 4);
  t.after(() => cache.dispose());
  const rows = Array.from({length: 6}, (_, i) => ({hash: String(i)}));
  const { signal } = new AbortController();
  await cache.trim(rows, signal);
  assert.equal(cache.prefetchedPages, 1);
  cache.setVisible(false);
  assert.equal(cache.prefetchedPages, 0);
  cache.setVisible(true);
  assert.equal(cache.prefetchedPages, 1);
  assert.equal((await cache.shift(rows, true, signal))[0].hash, '0');
});

test('worker layout preserves merge lanes and cancellation does not poison subsequent work', async t => {
  const cache = new CommitWindow();
  t.after(() => cache.dispose());
  const rows = [{hash:'a', parents:['b','c']}, {hash:'b', parents:['c']}, {hash:'c', parents:[]}];
  const abort = new AbortController();
  const work = cache.layout(rows, true, abort.signal);
  abort.abort();
  await assert.rejects(work, {name:'AbortError'});
  const signal = new AbortController().signal;
  await cache.reserve(rows, signal);
  const result = await cache.layout(rows, true, signal) as {rows: {edges: {target:number}[]}[]};
  assert.deepEqual(result.rows[0].edges.map(edge => edge.target), [0,1]);
});
