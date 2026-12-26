import { test } from 'node:test';
import assert from 'node:assert/strict';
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
