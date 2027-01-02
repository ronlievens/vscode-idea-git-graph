import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewContextActive, reviewFilePresentation } from '../src/prReview/reviewTreeView';
import { ReviewSessionData } from '../src/prReview/reviewSession';

test('tree items show viewed, changed and comment status with native codicons', () => {
  assert.deepEqual(reviewFilePresentation('src/a.ts', 'M', false, 2), {
    label: 'src/a.ts',
    description: '$(diff-modified) M · $(comment-discussion) 2',
    viewed: false,
    icon: 'circle-outline'
  });
  assert.deepEqual(reviewFilePresentation('new.ts', 'A', true, 0), {
    label: 'new.ts', description: '$(diff-added) A', viewed: true, icon: 'check'
  });
});

test('review context is active only for an active session', () => {
  assert.equal(reviewContextActive(undefined), false);
  const data: ReviewSessionData = {
    id: 'review', repository: '/repo', baseRef: 'main', headRef: 'topic',
    base: '1'.repeat(40), head: '2'.repeat(40), mergeBase: '1'.repeat(40),
    files: [], viewed: [], updatedAt: Date.now()
  };
  assert.equal(reviewContextActive(data.id), true);
});
