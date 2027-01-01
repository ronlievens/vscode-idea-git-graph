import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RebaseRange } from '../src/rebasePlan';

test('10k topological records preserve merge detection and autosquash order', () => {
  const lines = Array.from({ length: 10000 }, (_, i) =>
    i === 1 ? 'merge a b\0merge' : i.toString(16).padStart(40, '0') + ' parent\0' + (i % 2 ? 'fixup! change ' + (i-1) : 'change ' + i));
  const start = performance.now();
  const range = new RebaseRange();
  for (const line of lines) range.add(line);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 50, elapsed + 'ms');
  assert.equal(range.merges, true);
  assert.equal(range.rows.length, 9999);
  for (let i = 2; i < range.rows.length; i += 2) assert.equal(range.rows[i].link, range.rows[i-1].commit);
});
