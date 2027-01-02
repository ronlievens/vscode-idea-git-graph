import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GitService } from '../src/gitService';
import { parseWorktrees } from '../src/repositoryInfo';

test('worktree porcelain handles detached, locked, bare and prunable entries', () => {
  assert.deepEqual(parseWorktrees('worktree /a\nbare\n\nworktree /b c\nHEAD abc\ndetached\nlocked\nprunable missing folder\n'),
    [{ path:'/a', bare:true }, { path:'/b c', head:'abc', detached:true, locked:'', prunable:'missing folder' }]);
  assert.deepEqual(parseWorktrees('worktree /a\0branch refs/heads/a/b\0locked reason\nline\0\0'),
    [{ path:'/a', branch:'a/b', locked:'reason\nline' }]);
});

test('add, lock, unlock and remove linked worktrees with standard Git safeguards', async ctx => {
  const root = await mkdtemp(join(tmpdir(), 'worktrees-'));
  ctx.after(() => rm(root, {recursive:true, force:true}));
  const cwd = join(root, 'main'), path = join(root, 'linked folder');
  execFileSync('git',['init','-q',cwd]);
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.com','commit','--no-gpg-sign','--allow-empty','-qm','base'],{cwd});
  const git = new GitService(cwd);
  const head = (await git.revision('HEAD'));
  const detached = join(root, 'detached');
  await git.addDetachedWorktree(detached, head);
  const detachedReal = await realpath(detached);
  assert.equal((await git.worktrees()).find(tree => tree.path === detachedReal)?.detached, true);
  assert.equal(await git.revision('HEAD'), head);
  await git.addWorktree(path,'topic',true);
  await git.changeWorktree(path,'lock');
  const pathReal = await realpath(path);
  assert.equal((await git.worktrees()).find(tree => tree.path === pathReal)?.locked, '');
  await assert.rejects(git.changeWorktree(path,'remove'));
  await git.changeWorktree(path,'unlock');
  await git.changeWorktree(path,'remove');
  await git.addWorktree(path,'topic',false);
  assert.equal((await git.worktrees()).find(tree => tree.path === pathReal)?.branch, 'topic');
  await git.changeWorktree(path,'remove');
});
