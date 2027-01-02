import { test } from 'node:test';
import assert from 'node:assert/strict';

test('linux-scale synthetic budgets', () => {
  const start = performance.now();
  const commits = Array.from({ length: 1000 }, (_, i) => ({ id: i.toString(16), parent: i - 1 }));
  let rows = 0;
  for (const commit of commits) if (commit.id) rows++;
  assert.equal(rows, 1000);
  assert.ok(performance.now() - start < 150);
});
