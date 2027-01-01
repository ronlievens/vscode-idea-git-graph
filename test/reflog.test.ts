import { executeCommitAction } from '../src/commitActions';
import { createRefActions, deleteBranchWithUndo } from '../src/refActions';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GitService } from '../src/gitService';
import { parseReflog } from '../src/repositoryInfo';
import { redoPlan, restoreRedo, OfferUndo, planUndo, restoreUndo, withHeadUndo } from '../src/reflogUndo';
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
  assert.equal((await planUndo(git,signal)).target, run('rev-parse','HEAD^'));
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

async function undoRepo(ctx: import('node:test').TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'action-undo-'));
  ctx.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  run('init', '-q', '-b', 'main');
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.com');
  run('config', 'commit.gpgsign', 'false');
  const commit = async (value: string) => {
    await writeFile(join(cwd, 'file'), value);
    run('add', 'file');
    run('commit', '-qm', value);
    return run('rev-parse', 'HEAD');
  };
  const base = await commit('base');
  const tip = await commit('tip');
  const git = new GitService(cwd);
  let restore: Parameters<OfferUndo>[1] | undefined;
  const offer: OfferUndo = (_, undo) => { restore = undo; };
  const undo = () => { assert.ok(restore); return restore(() => {}); };
  return { git, run, commit, base, tip, offer, undo };
}

test('hard reset offers undo only after confirmation and refuses stale HEAD', async ctx => {
  const { git, run, base, tip, offer, undo } = await undoRepo(ctx);
  const reset = (ok: boolean) => executeCommitAction(git.repository,
    { type: 'reset', mode: 'hard', target: base }, async () => ok, offer);
  assert.equal(await reset(false), false);
  assert.throws(undo);
  await reset(true);
  assert.equal(run('rev-parse', 'HEAD'), base);
  await undo();
  assert.equal(run('rev-parse', 'HEAD'), tip);
  await assert.rejects(undo(), /changed/);
});

test('branch undo recreates the captured tip without overwriting a replacement', async ctx => {
  const { git, run, base, tip, offer, undo } = await undoRepo(ctx);
  run('branch', 'topic', base);
  await deleteBranchWithUndo(git, 'topic', undefined, () => {}, offer);
  run('branch', 'topic', tip);
  await assert.rejects(undo());
  assert.equal(run('rev-parse', 'topic'), tip);
  run('branch', '-D', 'topic');
  await undo();
  assert.equal(run('rev-parse', 'topic'), base);
});

for (const operation of ['merge', 'rebase'] as const) {
  test('undo ' + operation + ' abort restores the pre-abort revision', async ctx => {
    const { git, run, base, tip, commit, offer, undo } = await undoRepo(ctx);
    run('checkout', '-qb', 'topic', base);
    const topic = await commit('topic');
    assert.throws(() => run(operation, 'main'));
    const before = run('rev-parse', 'HEAD');
    await withHeadUndo(git, operation, () => git.resolveOperation(operation, 'abort'), offer);
    assert.equal(run('rev-parse', 'HEAD'), topic);
    await undo();
    assert.equal(run('rev-parse', 'HEAD'), before);
    assert.equal(run('rev-parse', 'topic'), topic);
    if (operation === 'merge') assert.equal(run('rev-parse', 'MERGE_HEAD'), tip);
    else assert.equal(run('branch', '--show-current'), '');
  });
}

test('remote branch undo restores only a missing ref', async ctx => {
  const { git, run, base, tip, offer, undo } = await undoRepo(ctx);
  const remote = join(git.repository, '.git', 'remote.git');
  run('init', '--bare', remote);
  run('remote', 'add', 'origin', remote);
  run('push', 'origin', base + ':refs/heads/topic');
  const actions = createRefActions(git, () => {}, {
    input: async () => undefined, pick: async () => undefined,
    confirm: async () => true, error: async message => assert.fail(message), offerUndo: offer
  });
  assert.equal(await actions.run('deleteRemoteBranch', 'origin/topic'), true);
  run('push', 'origin', tip + ':refs/heads/topic');
  await assert.rejects(undo());
  assert.equal(run('--git-dir', remote, 'rev-parse', 'topic'), tip);
  run('push', 'origin', ':refs/heads/topic');
  await undo();
  assert.equal(run('--git-dir', remote, 'rev-parse', 'topic'), base);
});

test('redo validates the exact post-undo HEAD and refuses dirty changes', async ctx => {
  const {git,run,tip,base} = await undoRepo(ctx);
  const signal = new AbortController().signal;
  await restoreUndo(git, await planUndo(git,signal), signal, () => {});
  assert.equal(run('rev-parse','HEAD'), base);
  const plan = redoPlan(git)!;
  await writeFile(join(git.repository,'dirty'),'x');
  await assert.rejects(restoreRedo(git,plan,()=>{}));
  await unlink(join(git.repository,'dirty'));
  await restoreRedo(git,plan,()=>{});
  assert.equal(run('rev-parse','HEAD'),tip);
  await assert.rejects(restoreRedo(git,plan,()=>{}));
});
