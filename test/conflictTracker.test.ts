import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../src/gitService';
import { registerConflictHandler } from '../src/gitProcess';
import { acceptConflicts, conflictBranches, scanConflicts, conflictSides } from '../src/conflictTracker';

test('counts complete blocks across chunks, including diff3 and CRLF', async ctx => {
  const root = await mkdtemp(join(tmpdir(), 'markers-'));
  ctx.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'a');
  const block = '<<<<<<< HEAD\r\na\r\n||||||| base\r\nb\r\n=======\r\nc\r\n>>>>>>> Stashed changes';
  await writeFile(file, 'x'.repeat(65532) + '\n' + block + '\n=======\n<<<<<<<\n>>>>>>>\n' + block);
  assert.deepEqual(await scanConflicts(file), { lines: [1, 11], stash: true });
  await writeFile(file, '\0\n' + block);
  assert.deepEqual((await scanConflicts(file)).lines, []);
});

test('stage 2 is the target during rebase and the current branch during merge', () => {
  assert.match(conflictSides('merge')[0], /Current branch/);
  assert.match(conflictSides('merge')[1], /being merged/);
  assert.match(conflictSides('rebase')[0], /Target branch/);
  assert.match(conflictSides('rebase')[1], /Your commit being replayed/);
});

test('checkout -m restores staged conflict and refuses unstaged changes', async ctx => {
  const cwd = await mkdtemp(join(tmpdir(), 'reopen-'));
  ctx.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  run('init', '-q');
  run('config', 'commit.gpgsign', 'false');
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.org');
  const git = new GitService(cwd);
  const path = join(cwd, 'file');
  async function commit(value: string) {
    await writeFile(path, value + '\n');
    run('add', 'file');
    run('commit', '-qm', value);
  }
  await commit('base');
  run('branch', 'other');
  await commit('left');
  const left = await git.headHash();
  run('checkout', 'other');
  await commit('right');
  const detected: string[][] = [];
  const listener = registerConflictHandler(async root => {
    detected.push(await new GitService(root).unmergedPaths());
  });
  ctx.after(() => listener.dispose());
  await assert.rejects(git.action('merge', left));
  assert.deepEqual(detected, [['file']]);
  assert.deepEqual(await git.unmergedPaths(), ['file']);
  const head = await git.headHash();
  await writeFile(path, 'resolved');
  run('add', 'file');
  await writeFile(path, 'changed');
  await assert.rejects(git.reopenConflict('file', head));
  assert.equal(await readFile(path, 'utf8'), 'changed');
  await writeFile(path, 'resolved');
  await git.reopenConflict('file', head);
  assert.deepEqual(await git.unmergedPaths(), ['file']);
  assert.deepEqual((await scanConflicts(path)).lines, [0]);
  for (const side of ['Yours', 'Theirs'] as const) {
    await acceptConflicts(git, ['file'], side, head);
    assert.deepEqual(await git.unmergedPaths(), []);
    assert.equal(run('show', ':file').toString(), side === 'Yours' ? 'right\n' : 'left\n');
    await assert.rejects(acceptConflicts(git, ['file'], side, head));
    await git.reopenConflict('file', head);
  }
});

test('bulk conflict sides cover deletion, content and operation labels', async ctx => {
  const root = await mkdtemp(join(tmpdir(), 'bulk-'));
  ctx.after(() => rm(root, {recursive:true,force:true}));
  const run = (...args:string[]) => execFileSync('git', args, {cwd:root,stdio:'pipe'}).toString().trim();
  run('init','-qb','main');
  run('config','user.name','Test');
  run('config','user.email','test@example.org');
  run('config','commit.gpgsign','false');
  const git = new GitService(root);
  const dir = join(root,'.git');
  for (const branch of ['base','main','topic']) {
    if (branch === 'topic') run('checkout','-q','topic');
    for (const file of ['one','two','three']) await writeFile(join(root,file),branch);
    run('add','-A');
    if (branch === 'topic') run('rm','-f','three');
    run('commit','-qm',branch);
    if (branch === 'base') run('branch','topic');
  }
  run('checkout','-q','main');
  const head = await git.headHash();
  assert.throws(() => run('merge','topic'));
  assert.deepEqual(await conflictBranches(git,dir,'merge'),['main','topic']);
  await assert.rejects(acceptConflicts(git,['one','unknown'],'Yours',head));
  await acceptConflicts(git,['one','three'],'Theirs',head);
  assert.deepEqual(await git.unmergedPaths(),['two']);
  assert.equal(run('show',':one'),'topic');
  assert.equal(run('ls-files','three'),'');
  run('merge','--abort');
  assert.throws(() => run('cherry-pick','topic'));
  assert.deepEqual(await conflictBranches(git,dir,'cherry-pick'),['main','topic']);
  run('cherry-pick','--abort');
  assert.throws(() => run('rebase','topic'));
  assert.deepEqual(await conflictBranches(git,dir,'rebase'),['topic','main']);
});
