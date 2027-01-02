import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommitDetailsCache } from '../src/commitDetailsCache';
import type { CommitDetails } from '../src/gitService';

const hash = (n: number) => n.toString(16).padStart(40, '0');

test('detail cache evicts by file budget in LRU order, isolates comparisons and skips oversized results', async () => {
  const calls: string[] = [];
  const cache = new CommitDetailsCache({
    repository: '/repo',
    async commitDetails(id) {
      calls.push(id);
      return { diff: { files: Array(id === hash(4) ? 15001 : 6000) } } as CommitDetails;
    }
  });
  const a = await cache.load(hash(1));
  await cache.load(hash(2));
  assert.equal(await cache.load(hash(1)), a);
  await cache.load(hash(3));
  await cache.load(hash(4));
  await cache.load(hash(4));
  assert.equal(await cache.load(hash(1)), a);
  await cache.load(hash(2));
  await cache.load(hash(2), hash(3));
  assert.deepEqual(calls, [1, 2, 3, 4, 4, 2, 2].map(hash));
});

test('detail cache caps entries at 50 and rejects cancelled hits', async () => {
  let calls = 0;
  const cache = new CommitDetailsCache({
    repository: '/repo',
    async commitDetails() {
      calls++;
      return { diff: { files: [] } } as unknown as CommitDetails;
    }
  });
  for (let i = 0; i < 51; i++) await cache.load(hash(i));
  await cache.load(hash(1));
  await cache.load(hash(0));
  assert.equal(calls, 52);
  await assert.rejects(cache.load(hash(0), undefined, AbortSignal.abort()), { name: 'AbortError' });
  cache.clear();
  await cache.load(hash(0));
  assert.equal(calls, 53);
});

test('clearing details during a read prevents stale cache insertion', async () => {
  const cache = new CommitDetailsCache({
    repository: '/repo',
    async commitDetails() { return { diff: { files: [] } } as unknown as CommitDetails; }
  });
  const pending = cache.load(hash(1));
  cache.clear();
  assert.notEqual(await pending, await cache.load(hash(1)));
});

test('cancelled reads cannot replace a newer result and revisits skip metadata work', async () => {
  const request = new AbortController();
  const current = { diff: { files: [] } } as unknown as CommitDetails;
  let reads = 0;
  const cache = new CommitDetailsCache({
    repository: '/repo',
    async commitDetails(id, options) {
      reads++;
      if (options?.signal === request.signal) {
        await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
      }
      return { ...current, hash: id };
    }
  });
  const first = cache.load(hash(1), undefined, request.signal);
  request.abort();
  const second = await cache.load(hash(2));
  await assert.rejects(first, { name: 'AbortError' });
  await cache.load(hash(1));
  assert.equal(await cache.load(hash(2), undefined, undefined, () => assert.fail('cached preview')), second);
  assert.equal(reads, 3);
});

test('byte budget promotes hits and bypasses a huge merge body even with few files', async () => {
  const calls: string[] = [];
  const cache = new CommitDetailsCache({
    repository: '/repo',
    async commitDetails(id) {
      calls.push(id);
      return { body: '界'.repeat(id === hash(4) ? 2_000_000 : 1000), diff: { files: [] } } as unknown as CommitDetails;
    }
  }, 5000);
  for (const id of [1, 2, 1, 3, 4, 4, 1, 2]) await cache.load(hash(id));
  assert.deepEqual(calls, [1, 2, 3, 4, 4, 2].map(hash));
  cache.clear();
  await cache.load(hash(1));
  assert.equal(calls.length, 7);
});

test('hiding drops displayed and reusable details even when a load completes late', async () => {
  const cache = new CommitDetailsCache({ repository: '/hidden', async commitDetails(id) {
    return { hash: id, diff: { files: [] } } as unknown as CommitDetails;
  } });
  const detail = await cache.load(hash(1));
  cache.display(detail);
  const pending = cache.load(hash(2));
  cache.setVisible(false);
  cache.display(await pending);
  assert.equal(cache.current(hash(1)), undefined);
  assert.equal(cache.current(hash(2)), undefined);
  cache.setVisible(true);
  assert.notEqual(await cache.load(hash(1)), detail);
  cache.clear();
});

test('binary streams enforce exact byte caps and preserve arbitrary bytes', async () => {
  const { gitResult, assemblePatch, patchLimit } = await import('../src/gitProcess');
  const chunks: Buffer[] = [];
  const result = await gitResult(process.cwd(), ['--version'], { maxBytes: 3, binary: chunk => chunks.push(chunk) });
  assert.equal(result.truncated, true);
  assert.equal((await assemblePatch(chunks)).toString(), 'git');
  const block = Buffer.alloc(1024);
  await assert.rejects(assemblePatch(Array(patchLimit / 1024 + 1).fill(block)), RangeError);
});

test('tabs share frozen metadata while replacement commits retain distinct values', async () => {
  const { shareMetadata } = await import('../src/commitDetailsCache');
  const value = { hash: hash(42), parents: [], subject: 'one', body: '', author: '', date: '', email: '',
    committer: { name: '', email: '', date: '' } };
  const shared = shareMetadata(value);
  assert.equal(shareMetadata({ ...value }), shared);
  assert.ok(Object.isFrozen(shared.parents) && Object.isFrozen(shared.committer));
  assert.notEqual(shareMetadata({ ...value, subject: 'two' }), shared);
});
