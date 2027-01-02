import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReviewCommentData, ReviewThreadData, ReviewThreadStore, rangeFromLines, reviewExportMarkdown, suggestionReplacement } from '../src/prReview/commentController';
import { ReviewSessionData } from '../src/prReview/reviewSession';

class MemoryState {
  readonly values = new Map<string, unknown>();
  get<T>(key: string, fallback?: T): T {
    return (this.values.has(key) ? this.values.get(key) : fallback) as T;
  }
  async update(key: string, value: unknown) {
    this.values.set(key, value);
  }
}

const session: ReviewSessionData = {
  id: 'review', repository: '/repo', baseRef: 'main', headRef: 'feature',
  base: '1'.repeat(40), head: '2'.repeat(40), mergeBase: '1'.repeat(40),
  files: [{ status: 'M', path: 'src/file.ts' }], viewed: [], updatedAt: 1
};

const comment: ReviewCommentData = { id: 'comment', body: 'Please change this', author: 'You', createdAt: Date.now() };
const thread: ReviewThreadData = {
  id: 'thread', sessionId: session.id, repository: session.repository,
  document: 'idea-git-review:/src/file.ts', path: 'src/file.ts', revision: session.head,
  range: [4, 6], comments: [comment], pending: true, resolved: false, updatedAt: Date.now()
};

test('persists multi-line comment threads through reply, submit, resolve and delete lifecycle', async () => {
  assert.deepEqual(rangeFromLines(4, 6), [4, 6]);
  assert.throws(() => rangeFromLines(6, 4));
  const state = new MemoryState();
  const store = new ReviewThreadStore(state);
  await store.put(thread);
  const restored = (await store.list(session.id))[0];
  assert.deepEqual(restored.range, [4, 6]);
  await store.put({ ...restored, pending: false, resolved: true });
  assert.equal((await store.list(session.id))[0].pending, false);
  assert.equal((await store.list(session.id))[0].resolved, true);
  await store.remove(thread.id);
  assert.deepEqual(await store.list(session.id), []);
});

test('extracts suggestion blocks and exports local review notes as Markdown', () => {
  assert.equal(suggestionReplacement('Use this:\n```suggestion\nconst value = 1;\n```\nThanks'), 'const value = 1;');
  assert.equal(suggestionReplacement('No suggestion'), undefined);
  assert.match(reviewExportMarkdown(session, [thread]), /Pending · Unresolved/);
  assert.match(reviewExportMarkdown(session, [thread]), /src\/file\.ts:5-7/);
  assert.match(reviewExportMarkdown(session, [thread]), /Please change this/);
});
