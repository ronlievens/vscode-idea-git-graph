import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GitService } from '../src/gitService';
import { parseReflog } from '../src/repositoryInfo';

test('reflog keeps selectors, age and tabs inside subjects', () => {
  const hash = 'b'.repeat(40);
  assert.deepEqual(parseReflog(hash + '\0HEAD@{1 day ago}\0Test\0reset: moving\tto HEAD~\ninvalid\n'),
    [{hash, selector:'HEAD@{0}', author:'Test', action:'reset', subject:'reset: moving\tto HEAD~', age:'1 day ago'}]);
});

test('recover a reset commit detached and on a new branch by immutable hash', async ctx => {
  const cwd = await mkdtemp(join(tmpdir(), 'reflog-'));
  ctx.after(() => rm(cwd, {recursive:true, force:true}));
  const run = (...args: string[]) => execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.com',...args],{cwd}).toString().trim();
  run('init','-q');
  const git = new GitService(cwd);
  for (const msg of ['base','lost']) run('commit','--no-gpg-sign','--allow-empty','-qm',msg);
  const lost = run('rev-parse','HEAD');
  run('reset','--hard','HEAD~');
  const entry = (await git.reflog()).find(e => e.hash === lost)!;
  assert.equal(entry.subject,'commit: lost');
  assert.equal(entry.unreachable, true);
  assert.equal(entry.author, 'Test');
  run('tag', '--no-sign', 'saved', lost);
  assert.equal((await git.reflog()).find(e => e.hash === lost)?.unreachable, false);
  await git.checkoutRecovery(entry.hash);
  assert.equal(run('branch','--show-current'),'');
  await git.checkoutRecovery(entry.hash,'recovered');
  assert.equal(run('rev-parse','recovered'),lost);
});
