import test from 'node:test';
import assert from 'node:assert/strict';
import { PageWorker } from '../src/pageWorker';

test('page worker parses large unified diffs into bounded diff rows', async () => {
  const patch = '@@ -1,100001 +1,100001 @@\n' +
    Array.from({ length: 100001 }, (_, index) => `-old-${index}\n+new-${index}`).join('\n');
  const worker = new PageWorker();
  try {
    const result = await worker.convert<{ rows: unknown[]; truncated: boolean }>({
      diff: patch,
      byteThreshold: 256 * 1024,
    });
    assert.equal(result.truncated, false);
    assert.equal(result.rows.length, 100001);
  } finally {
    worker.dispose();
  }
});
