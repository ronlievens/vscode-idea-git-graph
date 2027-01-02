import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitService } from '../src/gitService';
import { reviewRevisionContent, ReviewSession, ReviewSessionData, ReviewSessionStore } from '../src/prReview/reviewSession';

class MemoryState {
  readonly values = new Map<string, unknown>();
  get<T>(key: string, fallback?: T): T {
    return (this.values.has(key) ? this.values.get(key) : fallback) as T;
  }
  async update(key: string, value: unknown) {
    this.values.set(key, value);
  }
}

test('resolves a merge base and loads a revision document without changing the worktree', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'review-session-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  run('init', '-q');
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.com');
  run('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'reviewed.txt'), 'base\n');
  run('add', '.'); run('commit', '-qm', 'base');
  const base = run('rev-parse', 'HEAD');
  run('checkout', '-qb', 'review');
  await writeFile(join(dir, 'reviewed.txt'), 'head\n');
  run('commit', '-qam', 'head');
  const head = run('rev-parse', 'HEAD');
  const service = new GitService(dir);
  run('update-ref', 'refs/pull/123/head', head);
  run('update-ref', 'refs/merge-requests/45/head', head);
  assert.deepEqual((await service.reviewRefs()).map(ref => ref.name), [
    'refs/merge-requests/45/head', 'refs/pull/123/head'
  ]);
  assert.equal(await service.mergeBase(base, head), base);
  const state = new MemoryState();
  const store = new ReviewSessionStore(state);
  const session = await ReviewSession.open(service, base, head, store);
  assert.equal(session.data.mergeBase, base);
  assert.deepEqual(session.data.files.map(file => file.path), ['reviewed.txt']);
  await session.markViewed('reviewed.txt');
  const restored = await ReviewSession.open(service, base, head, store);
  assert.equal(restored.viewed.has('reviewed.txt'), true);
  assert.throws(() => restored.markViewed('../outside'));
  await restored.setCommitRange(service, [base, head]);
  const ranged = await ReviewSession.open(service, base, head, store);
  assert.deepEqual(ranged.commitRange, [base, head]);
  assert.deepEqual(ranged.data.files.map(file => file.path), ['reviewed.txt']);
  await assert.rejects(ranged.setCommitRange(service, [head, base]), /Commit range must be inside/);
  await ranged.setCommitRange(service);
  assert.equal((await ReviewSession.open(service, base, head, store)).commitRange, undefined);
  const uri = { query: JSON.stringify({ repository: dir, revision: head, path: 'reviewed.txt' }) };
  assert.equal(await reviewRevisionContent(uri, async repository => repository === dir ? dir : undefined), 'head\n');
  assert.equal(run('status', '--porcelain'), '');
});

test('prunes stale sessions and bounds the workspace-state LRU', async () => {
  const base = '1'.repeat(40), head = '2'.repeat(40);
  const state = new MemoryState();
  const now = 2_600_000_000;
  const store = new ReviewSessionStore(state, () => now);
  const data = (index: number, updatedAt: number): ReviewSessionData => ({
    id: String(index), repository: '/repo', baseRef: base, headRef: head, base, head, mergeBase: base,
    files: [{ status: 'M', path: 'file.txt' }], viewed: [], updatedAt
  });
  for (let index = 0; index < 13; index++) await store.put(data(index, now - (index === 12 ? 31 * 24 * 60 * 60 * 1000 : index)));
  const sessions = await store.list();
  assert.equal(sessions.length, 12);
  assert.equal(sessions.some(session => session.id === '12'), false);
  assert.equal(sessions.some(session => session.id === '0'), true);
});

test('rejects invalid review document paths and URIs', async () => {
  await assert.rejects(reviewRevisionContent({
    query: JSON.stringify({ repository: '/repo', revision: '3'.repeat(40), path: '../secret' })
  }, async () => '/repo'), /Invalid review revision URI/);
  await assert.rejects(reviewRevisionContent({ query: '{' }, async () => '/repo'), /Invalid review revision URI/);
});
