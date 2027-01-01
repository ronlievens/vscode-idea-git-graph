import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gitResult } from '../src/gitProcess';
import { GitCursor } from '../src/gitCursor';

test('abort during consumption suppresses further callbacks', async () => {
  const request = new AbortController();
  let stale = 0;
  await assert.rejects(gitResult('.', ['--version'], { signal: request.signal, maxBytes: 2,
    consume() { if (request.signal.aborted) stale++; request.abort(); return false; },
    onTruncate() { stale++; }
  }), { name: 'AbortError' });
  assert.equal(stale, 0);
});

test('superseded cursor never publishes rows', async () => {
  const cursor = new GitCursor();
  const read = () => cursor.read('.', ['--version'], 'line', 0, 1);
  const old = read();
  const current = read();
  await assert.rejects(old, { name: 'AbortError' });
  assert.equal((await current).length, 1);
  cursor.dispose();
});
