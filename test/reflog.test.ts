import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GitService } from '../src/gitService';
import { parseReflog } from '../src/repositoryInfo';
import { planUndo, restoreUndo } from '../src/reflogUndo';
import { writeFile, unlink } from 'node:fs/promises';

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


test('undo checks dirty and stale state, restores reset and switches back without moving branches', async ctx => {
  const cwd = await mkdtemp(join(tmpdir(), 'undo-'));
  ctx.after(() => rm(cwd, {recursive:true, force:true}));
  const run = (...args: string[]) => execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.com',...args],{cwd}).toString().trim();
  run('init','-q','-b','primary');
  for (const msg of ['base','tip']) run('commit','--no-gpg-sign','--allow-empty','-qm',msg);
  const git = new GitService(cwd);
  const {signal} = new AbortController();
  await assert.rejects(planUndo(git,signal));
  const tip = run('rev-parse','HEAD');
  run('reset','--hard','HEAD^');
  const plan = await planUndo(git,signal);
  assert.equal(plan.target,tip);
  await writeFile(join(cwd,'dirty'),'unsaved');
  await assert.rejects(restoreUndo(git,plan,signal,()=>{}));
  await unlink(join(cwd,'dirty'));
  await assert.rejects(restoreUndo(git,plan,signal,()=>{throw Error('dirty editor');}),/dirty editor/);
  await restoreUndo(git,plan,signal,()=>{});
  assert.equal(run('rev-parse','HEAD'),tip);
  run('checkout','-qb','side','HEAD^');
  await assert.rejects(restoreUndo(git,plan,signal,()=>{}));
  await restoreUndo(git,await planUndo(git,signal),signal,()=>{});
  assert.equal(run('branch','--show-current'),'primary');
  assert.equal(run('rev-parse','side'),run('rev-parse','HEAD^'));
});

test('undo amend, merge and completed rebase recover the original branch tip', async ctx => {
  const cwd = await mkdtemp(join(tmpdir(), 'undo-history-'));
  ctx.after(() => rm(cwd, {recursive:true, force:true}));
  const run = (...args: string[]) => execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.com',
    '-c','commit.gpgsign=false', ...args],{cwd}).toString().trim();
  const git = new GitService(cwd);
  const {signal} = new AbortController();
  const undo = async (target: string) => {
    const plan = await planUndo(git,signal);
    assert.equal(plan.target,target);
    await restoreUndo(git,plan,signal,()=>{});
    assert.equal(run('rev-parse','HEAD'),target);
  };
  run('init','-q','-b','primary');
  run('commit','--allow-empty','-qm','base');
  run('branch','topic');
  run('commit','--allow-empty','-qm','advance');
  const tip = run('rev-parse','HEAD');
  run('commit','--allow-empty','--amend','-qm','new message');
  await undo(tip);
  run('checkout','-q','topic');
  await writeFile(join(cwd,'topic.txt'),'topic');
  run('add','topic.txt');
  run('commit','-qm','topic');
  const topic = run('rev-parse','HEAD');
  run('merge','--no-edit','primary');
  await undo(topic);
  run('rebase','-q','primary');
  await undo(topic);
});
