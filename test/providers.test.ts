import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewProvider, ReviewCache } from '../src/graphPresentation';

test('review providers require matching origins, extensions and registered commands', () => {
  const remote = 'git@github.com:team/project.git';
  const commands = ['pr.openDescription'];
  assert.equal(reviewProvider(remote,()=>false,commands),undefined);
  assert.equal(reviewProvider(remote,()=>true,[]),undefined);
  assert.equal(reviewProvider('https://github.com.invalid/team/project',()=>true,commands),undefined);
  assert.equal(reviewProvider(remote,()=>true,commands)?.issues,'https://github.com/team/project/issues/<num>');
  assert.equal(reviewProvider('https://gitlab.com/group/sub/repo.git',()=>true,['gl.showCurrentBranchMr'])?.issues,
    'https://gitlab.com/group/sub/repo/-/issues/<num>');
});

test('local review links evict least recently used entries', () => {
  const cache = new ReviewCache<number>();
  for (let i=0;i<128;i++) cache.get(String(i),()=>i);
  cache.get('0',()=>-1);
  cache.get('128',()=>128);
  assert.equal(cache.size,128);
  assert.equal(cache.get('0',()=>-1),0);
  assert.equal(cache.get('1',()=>-1),-1);
});

test('review actions only use commands advertised by the active provider and editor', () => {
  const provider = reviewProvider('git@github.com:a/b.git', () => true,
    ['pr.openDescription', 'pr.pick', 'workbench.panel.comments.focus']);
  assert.equal(provider?.checkout, 'pr.pick');
  assert.equal(provider?.threads, 'workbench.panel.comments.focus');
  assert.equal(reviewProvider('git@github.com:a/b.git', () => false, ['pr.openDescription']), undefined);
});
