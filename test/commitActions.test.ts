import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { registerConflictHandler } from '../src/gitProcess';
import { executeCommitAction, RebaseEditStopped } from '../src/commitActions';

test('multiRevert and multiDrop validate and process nonconsecutive selections in history order', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'multi-actions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  const commit = async (name: string) => { await writeFile(join(dir, name), name); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  const base = await commit('base'); const one = await commit('one'); await commit('gap'); const two = await commit('two'); const tip = await commit('tip');
  const run = (type: 'multiRevert' | 'multiDrop', hashes: string[], confirm = async (_message: string) => true) => executeCommitAction(dir, { type, hashes }, confirm);
  for (const type of ['multiRevert', 'multiDrop'] as const) {
    await assert.rejects(run(type, [one]), /at least two/i);
    await assert.rejects(run(type, ['HEAD', one]), /hash/i);
    await assert.rejects(run(type, [one, one.toUpperCase()]), /duplicate/i);
    assert.equal(await run(type, [one, two], async () => false), false);
    assert.equal(git('rev-parse', 'HEAD'), tip);
    await assert.rejects(run(type, [base, one]), /root/i);
    await assert.rejects(run(type, [one, two], async () => { await writeFile(join(dir, 'dirty'), 'x'); return true; }), /clean/i);
    await rm(join(dir, 'dirty'));
  }
  let prompt = '';
  assert.equal(await run('multiRevert', [one, two], async message => { prompt = message; return true; }), true);
  assert.match(prompt, new RegExp(`${two}[\\s\\S]*${one}`));
  assert.deepEqual(git('log', '--reverse', '--format=%s', `${tip}..HEAD`).split('\n'), ['Revert "two"', 'Revert "one"']);
  git('reset', '--hard', tip);
  assert.equal(await run('multiDrop', [two, one], async message => { prompt = message; return true; }), true);
  assert.match(prompt, new RegExp(`drop ${one}[\\s\\S]*pick [0-9a-f]+[\\s\\S]*drop ${two}`));
  assert.deepEqual(git('log', '--reverse', '--format=%s').split('\n'), ['base', 'gap', 'tip']);
});

test('multiRevert and multiDrop leave conflicts for Git continue or abort', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'multi-conflict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'file'), 'base\n'); git('add', 'file'); git('commit', '-qm', 'base');
  await writeFile(join(dir, 'file'), 'one\n'); git('commit', '-qam', 'one'); const one = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'other'), 'two'); git('add', 'other'); git('commit', '-qm', 'two'); const two = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'file'), 'tip\n'); git('commit', '-qam', 'tip'); const tip = git('rev-parse', 'HEAD');
  for (const type of ['multiRevert', 'multiDrop'] as const) {
    await assert.rejects(executeCommitAction(dir, { type, hashes: [one, two] }, async () => true));
    if (type === 'multiRevert') assert.equal(git('rev-parse', 'REVERT_HEAD'), one);
    else await access(join(dir, '.git', 'rebase-merge'));
    git(type === 'multiRevert' ? 'revert' : 'rebase', '--abort');
    assert.equal(git('rev-parse', 'HEAD'), tip);
    assert.equal(git('status', '--porcelain'), '');
  }
  for (const type of ['multiRevert', 'multiDrop'] as const) {
    await assert.rejects(executeCommitAction(dir, { type, hashes: [one, two] }, async () => true));
    await writeFile(join(dir, 'file'), 'resolved\n'); git('add', 'file');
    git(type === 'multiRevert' ? 'revert' : 'rebase', '--continue');
    assert.equal(git('status', '--porcelain'), '');
    git('reset', '--hard', tip);
  }
});

test('multiRevert and multiDrop reject branch changes, detached HEAD, side commits and merges', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'multi-safety-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  const commit = async (name: string) => { await writeFile(join(dir, name), name); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  const base = await commit('base'); const one = await commit('one'); const two = await commit('two');
  const branch = git('branch', '--show-current'); git('branch', 'same');
  git('checkout', '-qb', 'side', base); const side = await commit('side'); git('checkout', '-q', branch);
  for (const type of ['multiRevert', 'multiDrop'] as const) {
    const run = (hashes: string[], confirm = async () => true) => executeCommitAction(dir, { type, hashes }, confirm);
    await assert.rejects(run([one, side]), /history/i);
    await assert.rejects(run([one, two], async () => { git('checkout', '-q', 'same'); return true; }), /branch changed/i);
    git('checkout', '-q', '--detach'); await assert.rejects(run([one, two]), /attached branch/i);
    git('checkout', '-q', branch);
  }
  git('merge', '--no-ff', '-qm', 'merge', 'side');
  for (const type of ['multiRevert', 'multiDrop'] as const) await assert.rejects(executeCommitAction(dir, { type, hashes: [one, two] }, async () => true), /merge/i);
  const target = git('rev-parse', 'HEAD');
  for (const type of ['revert', 'cherryPick'] as const) {
    await executeCommitAction(dir, { type, target }, async message => {
      assert.match(message, /-m 1/);
      return true;
    });
    assert.equal(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', (type === 'revert' ? two : target) + '^{tree}'));
  }
});

test('multiCherryPick validates and applies a linear selection oldest first', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'multi-pick-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  const commit = async (name: string) => { await writeFile(join(dir, name), name); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  const base = await commit('base'); const branch = git('branch', '--show-current');
  git('checkout', '-qb', 'source'); const one = await commit('one'); await commit('gap'); const two = await commit('two');
  git('checkout', '-qb', 'side', base); const side = await commit('side');
  git('checkout', '-q', branch);
  const run = (hashes: string[], confirm = async (_message: string) => true) => executeCommitAction(dir, { type: 'multiCherryPick', hashes }, confirm);
  await assert.rejects(run([]), /at least two/i);
  await assert.rejects(run([one]), /at least two/i);
  await assert.rejects(run(['HEAD', one]), /hash/i);
  await assert.rejects(run([one, one.toUpperCase()]), /duplicate/i);
  await assert.rejects(run([one, side]), /linear|ancestor/i);
  assert.equal(await run([two, one], async () => false), false);
  assert.equal(git('rev-parse', 'HEAD'), base);
  await writeFile(join(dir, 'dirty'), 'dirty');
  await assert.rejects(run([two, one]), /clean/i);
  await rm(join(dir, 'dirty'));
  await assert.rejects(run([two, one], async () => { await writeFile(join(dir, 'dirty'), 'dirty'); return true; }), /clean/i);
  await rm(join(dir, 'dirty'));
  git('branch', 'same');
  await assert.rejects(run([two, one], async () => { git('checkout', '-q', 'same'); return true; }), /branch changed/i);
  git('checkout', '-q', branch);
  let prompt = '';
  assert.equal(await run([two, one], async message => { prompt = message; return true; }), true);
  assert.match(prompt, new RegExp(`${one}[\\s\\S]*${two}`));
  assert.deepEqual(git('log', '--reverse', '--format=%s', `${base}..HEAD`).split('\n'), ['one', 'two']);
});

test('multiCherryPick rejects merges and preserves Git conflict sequencer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'multi-pick-conflict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'file'), 'base\n'); git('add', 'file'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
  const branch = git('branch', '--show-current'); git('checkout', '-qb', 'source');
  await writeFile(join(dir, 'file'), 'source\n'); git('commit', '-qam', 'one'); const one = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'other'), 'two'); git('add', 'other'); git('commit', '-qm', 'two'); const two = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'side', base); await writeFile(join(dir, 'side'), 'side'); git('add', 'side'); git('commit', '-qm', 'side');
  git('checkout', '-q', 'source'); git('merge', '--no-ff', '-qm', 'merge', 'side'); const merge = git('rev-parse', 'HEAD');
  git('checkout', '-q', branch); await writeFile(join(dir, 'file'), 'target\n'); git('commit', '-qam', 'target'); const target = git('rev-parse', 'HEAD');
  const run = (hashes: string[]) => executeCommitAction(dir, { type: 'multiCherryPick', hashes }, async () => true);
  await assert.rejects(run([one, merge]), /merge/i);
  await assert.rejects(run([two, one]));
  assert.equal(git('rev-parse', 'CHERRY_PICK_HEAD'), one);
  await assert.rejects(run([one, two]), /operation|clean/i);
  await writeFile(join(dir, 'file'), 'resolved\n'); git('add', 'file'); git('cherry-pick', '--continue');
  assert.deepEqual(git('log', '--reverse', '--format=%s', `${target}..HEAD`).split('\n'), ['one', 'two']);
  git('reset', '--hard', target);
  await assert.rejects(run([one, two]));
  git('cherry-pick', '--abort');
  assert.equal(git('rev-parse', 'HEAD'), target);
  assert.equal(git('status', '--porcelain'), '');
});

test('multiSquash validates selection and squashes only the selected consecutive commits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'multi-squash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  const commit = async (name: string) => { await writeFile(join(dir, name), name); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  const base = await commit('base'); const one = await commit('one'); const two = await commit('two'); const three = await commit('three');
  const run = (hashes: string[], confirm = async (_message: string) => true) => executeCommitAction(dir, { type: 'multiSquash', hashes, message: 'combined\n\nbody' }, confirm);
  await assert.rejects(run([one]), /at least two/i);
  await assert.rejects(run([one, one]), /duplicate/i);
  await assert.rejects(run([one, three]), /consecutive/i);
  await assert.rejects(run([base, one]), /root/i);
  await assert.rejects(run(['HEAD', one]), /hash/i);
  assert.equal(await run([two, one], async () => false), false);
  assert.equal(git('rev-parse', 'HEAD'), three);
  await writeFile(join(dir, 'untracked'), 'dirty');
  await assert.rejects(run([one, two]), /clean/i);
  await rm(join(dir, 'untracked'));
  await assert.rejects(run([one, two], async () => { await writeFile(join(dir, 'untracked'), 'dirty'); return true; }), /clean/i);
  await rm(join(dir, 'untracked'));
  let prompt = '';
  assert.equal(await run([two, one], async message => { prompt = message; return true; }), true);
  assert.match(prompt, new RegExp(`pick ${one}[\\s\\S]*fixup ${two}[\\s\\S]*pick ${three}`));
  assert.deepEqual(git('log', '--reverse', '--format=%s').split('\n'), ['base', 'combined', 'three']);
  assert.equal(git('log', '-1', '--format=%B', 'HEAD~1'), 'combined\n\nbody');
  assert.equal(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', `${three}^{tree}`));
});

test('multiSquash rejects side branches, merges, detached HEAD and branch changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'multi-squash-merge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  const commit = async (name: string) => { await writeFile(join(dir, name), name); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  await commit('base'); const one = await commit('one'); const two = await commit('two');
  const branch = git('branch', '--show-current');
  git('branch', 'same'); git('checkout', '-qb', 'side', one); const side = await commit('side'); git('checkout', '-q', branch);
  const run = (hashes: string[], confirm = async () => true) => executeCommitAction(dir, { type: 'multiSquash', hashes, message: 'combined' }, confirm);
  await assert.rejects(run([one, side]), /consecutive/i);
  await assert.rejects(run([one, two], async () => { git('checkout', '-q', 'same'); return true; }), /Branch changed/i);
  git('checkout', '-q', '--detach');
  await assert.rejects(run([one, two]), /attached branch/i);
  git('checkout', '-q', branch); git('merge', '--no-ff', '-qm', 'merge', 'side');
  await assert.rejects(run([one, two]), /merge/i);
});

test('editMessage validates and rewrites a selected commit without changing its tree', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'edit-message-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'base'); const root = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'a'), 'a'); git('add', 'a'); git('commit', '-qm', 'one'); const one = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'b'), 'b'); git('add', 'b'); git('commit', '-qm', 'two'); const tip = git('rev-parse', 'HEAD');
  const run = (message: string, confirm = async () => true) => executeCommitAction(dir, { type: 'editMessage', target: one, message }, confirm);
  await assert.rejects(run('   '), /message/i);
  await assert.rejects(run('bad\0message'), /message/i);
  assert.equal(await run('new', async () => false), false);
  assert.equal(git('rev-parse', 'HEAD'), tip);
  await run('new\n\nbody');
  assert.equal(git('log', '-1', '--format=%B', 'HEAD~1'), 'new\n\nbody');
  assert.equal(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', `${tip}^{tree}`));
  await executeCommitAction(dir, { type: 'editMessage', target: root, message: 'new root' }, async () => true);
  assert.equal(git('log', '--reverse', '--format=%s').split('\n')[0], 'new root');
});

test('message amendments survive interrupted rebases and can be continued or aborted', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'message-resume-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'base');
  await writeFile(join(dir, 'a'), 'a'); git('add', 'a'); git('commit', '-qm', 'one'); const one = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'b'), 'b'); git('add', 'b'); git('commit', '-qm', 'two'); const tip = git('rev-parse', 'HEAD');
  await writeFile(join(dir, '.git', 'hooks', 'commit-msg'), '#!/bin/sh\nif test -f .git/fail-message && grep -q "special message" "$1"; then rm .git/fail-message; exit 1; fi\n', { mode: 0o755 });
  for (const action of [{ type: 'editMessage' as const, target: one, message: 'special message\n\nbody' }, { type: 'multiSquash' as const, hashes: [one, tip], message: 'special message\n\nbody' }]) {
    await writeFile(join(dir, '.git', 'fail-message'), '');
    await assert.rejects(executeCommitAction(dir, action, async () => true));
    await access(join(dir, '.git', 'rebase-merge'));
    git('rebase', '--continue');
    assert.equal(git('log', '-1', '--format=%B', action.type === 'editMessage' ? 'HEAD~1' : 'HEAD'), 'special message\n\nbody');
    git('reset', '--hard', tip);
    await writeFile(join(dir, '.git', 'fail-message'), '');
    await assert.rejects(executeCommitAction(dir, action, async () => true));
    git('rebase', '--abort');
    assert.equal(git('rev-parse', 'HEAD'), tip);
  }
});

test('commit actions and interactive rebase', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'commit actions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgSign', 'false');
  const commit = async (name: string) => {
    await writeFile(join(dir, name), name);
    git('add', '--', name);
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  const first = await commit('first');
  const second = await commit('second');
  const third = await commit('third');
  const yes = async () => true;
  assert.equal(await executeCommitAction(dir, { type: 'reset', target: first, mode: 'hard' }, async () => false), false);
  assert.equal(git('rev-parse', 'HEAD'), third);
  await assert.rejects(executeCommitAction(dir, { type: 'reset', target: '--hard', mode: 'hard' }, yes), /Invalid revision/);
  await assert.rejects(executeCommitAction(dir, { type: 'interactiveRebase', upstream: first, steps: [{ commit: second, action: 'pick' }, { commit: second, action: 'fixup' }] }, yes), /exactly once/);
  await assert.rejects(executeCommitAction(dir, { type: 'interactiveRebase', upstream: first, steps: [{ commit: second, action: 'fixup' }, { commit: third, action: 'pick' }] }, yes), /preceding pick/);
  await executeCommitAction(dir, { type: 'interactiveRebase', upstream: first, steps: [{ commit: second, action: 'pick' }, { commit: third, action: 'fixup' }] }, yes);
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  assert.equal(git('log', '-1', '--format=%s'), 'second');
  await executeCommitAction(dir, { type: 'undo', target: 'HEAD' }, yes);
  assert.equal(git('rev-parse', 'HEAD'), first);
  assert.match(git('status', '--porcelain'), /A  second/);
  await executeCommitAction(dir, { type: 'reset', target: first, mode: 'hard' }, yes);
  await executeCommitAction(dir, { type: 'cherryPick', target: second }, yes);
  await executeCommitAction(dir, { type: 'revert', target: 'HEAD' }, yes);
  assert.match(git('log', '-1', '--format=%s'), /^Revert/);
  await assert.rejects(executeCommitAction(dir, { type: 'undo', target: 'HEAD' }, async () => { git('reset', '--hard', first); return true; }), /HEAD changed/);
});

test('one-click fixup validates ancestry, warns for published history and autostashes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'commit-extra-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false'); git('config', 'tag.gpgSign', 'false');
  const commit = async (name: string) => { await writeFile(join(dir, name), name); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  await commit('base'); const one = await commit('one'); const tip = await commit('two');
  const run = (target: string, confirm = async (_message: string): Promise<boolean> => assert.fail('Unexpected prompt')) =>
    executeCommitAction(dir, { type: 'fixupAndAutosquash', target }, confirm);
  const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated');
  await writeFile(join(dir, 'fix'), 'fix');
  git('add', 'fix');
  await assert.rejects(run(unrelated), /ancestor of HEAD/);
  git('update-ref', 'refs/remotes/origin/shared', one);
  let prompt = '';
  assert.equal(await run(one, async message => { prompt = message; return false; }), false);
  assert.match(prompt, /already published on origin\/shared/);
  assert.ok(prompt.includes('commit --fixup=' + one));
  assert.ok(prompt.includes('rebase -i --autosquash --autostash ' + one + '~1'));
  assert.equal(git('rev-parse', 'HEAD'), tip);
  git('update-ref', '-d', 'refs/remotes/origin/shared');
  await writeFile(join(dir, 'two'), 'unstaged');
  git('config', 'sequence.editor', 'false');
  assert.equal(await run(one), true);
  assert.equal(git('show', 'HEAD~1:fix'), 'fix');
  assert.equal(git('log', '--format=%s'), 'two\none\nbase');
  assert.equal(git('status', '--short'), 'M two');
});

test('one-click fixup reports rebase conflicts and leaves them available for resolution', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fixup-conflict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  for (const value of ['base', 'target', 'later', 'fix']) {
    await writeFile(join(dir, 'file'), value);
    git('add', 'file');
    if (value !== 'fix') git('commit', '-qm', value);
  }
  const target = git('rev-parse', 'HEAD~1');
  let reported = '';
  const handler = registerConflictHandler(async repository => { reported = repository; });
  t.after(() => handler.dispose());
  await assert.rejects(executeCommitAction(dir, { type: 'fixupAndAutosquash', target }, async () => true));
  assert.equal(reported, dir);
  const { recoveryState } = await import('../src/reflogUndo');
  const { GitService } = await import('../src/gitService');
  const progress = await recoveryState(new GitService(dir));
  assert.equal(progress.original, git('rev-parse', 'ORIG_HEAD'));
  assert.ok(progress.todo.length && progress.done.length);
  assert.equal(git('diff', '--name-only', '--diff-filter=U'), 'file');
  git('rebase', '--abort');
  assert.equal(git('log', '-1', '--format=%s'), 'fixup! target');
});

test('undo selection, drop, fixup and keep reset', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'commit-extra-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false'); git('config', 'tag.gpgSign', 'false');
  const commit = async (name: string) => { await writeFile(join(dir, name), name); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  const base = await commit('base'); const one = await commit('one'); await commit('two');
  const yes = async () => true;
  await assert.rejects(executeCommitAction(dir, { type: 'undo', target: one }, yes), /HEAD/);
  await assert.rejects(executeCommitAction(dir, { type: 'drop', target: base }, yes), /exactly one parent/);
  await assert.rejects(executeCommitAction(dir, { type: 'fixup', target: one }, yes), /Staged changes/);
  const branch = git('symbolic-ref', 'HEAD');
  await executeCommitAction(dir, { type: 'drop', target: one }, yes);
  assert.equal(git('symbolic-ref', 'HEAD'), branch);
  assert.equal(git('log', '-1', '--format=%s'), 'two');
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  await writeFile(join(dir, 'fix'), 'fix'); git('add', 'fix');
  await executeCommitAction(dir, { type: 'fixup', target: base, autosquash: true }, yes);
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  assert.equal(git('log', '--format=%s').split('\n')[1], 'base');
  await executeCommitAction(dir, { type: 'reset', target: 'HEAD~1', mode: 'keep' }, yes);
  assert.equal(git('log', '-1', '--format=%s'), 'base');
  await writeFile(join(dir, 'squash'), 'squash'); git('add', 'squash');
  await executeCommitAction(dir, { type: 'squash', target: 'HEAD' }, yes);
  assert.match(git('log', '-1', '--format=%s'), /^squash! base/);
});

test('squash preserves messages', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'commit-squash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false'); git('config', 'tag.gpgSign', 'false');
  git('commit', '--allow-empty', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'a'), 'a'); git('add', 'a'); git('commit', '-qm', 'one'); const one = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'b'), 'b'); git('add', 'b'); git('commit', '-qm', 'two'); const two = git('rev-parse', 'HEAD');
  await executeCommitAction(dir, { type: 'interactiveRebase', upstream: base, steps: [{ commit: one, action: 'pick' }, { commit: two, action: 'squash' }] }, async () => true);
  assert.match(git('log', '-1', '--format=%B'), /one[\s\S]*two/);
});

test('reword messages in order and stop for edit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'commit-reword-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' } }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false'); git('config', 'tag.gpgSign', 'false');
  git('commit', '--allow-empty', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'a'), 'a'); git('add', 'a'); git('commit', '-qm', 'one'); const one = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'b'), 'b'); git('add', 'b'); git('commit', '-qm', 'two'); const two = git('rev-parse', 'HEAD');
  const yes = async () => true;
  await executeCommitAction(dir, { type: 'interactiveRebase', upstream: base, steps: [{ commit: one, action: 'reword', message: 'new one' }, { commit: two, action: 'squash' }] }, yes);
  assert.match(git('log', '-1', '--format=%B'), /new one[\s\S]*two/);
  git('reset', '--hard', two);
  await assert.rejects(executeCommitAction(dir, { type: 'interactiveRebase', upstream: base, steps: [{ commit: one, action: 'reword', message: 'new one' }, { commit: two, action: 'edit' }] }, yes), RebaseEditStopped);
  assert.equal(git('log', '-1', '--format=%s', 'HEAD~1'), 'new one');
  const { detectOperation } = await import('../src/gitOperation');
  const { GitService } = await import('../src/gitService');
  assert.equal((await detectOperation(new GitService(dir), join(dir, '.git')))?.editing, true);
  git('rebase', '--abort');
  await executeCommitAction(dir, { type: 'interactiveRebase', upstream: base, steps: [{ commit: one, action: 'reword', message: 'new one\n\nbody' }, { commit: two, action: 'reword', message: 'new two' }] }, yes);
  assert.equal(git('log', '-1', '--format=%s'), 'new two');
  assert.equal(git('log', '-1', '--format=%B', 'HEAD~1'), 'new one\n\nbody');
  const first = git('rev-parse', 'HEAD~1'); const second = git('rev-parse', 'HEAD');
  await assert.rejects(executeCommitAction(dir, { type: 'interactiveRebase', upstream: base, steps: [{ commit: first, action: 'edit' }, { commit: second, action: 'pick' }] }, yes), RebaseEditStopped);
  assert.equal(git('rev-parse', 'HEAD'), first);
  git('commit', '--amend', '-qm', 'amended'); git('rebase', '--continue');
  assert.equal(git('log', '-1', '--format=%s', 'HEAD~1'), 'amended');
  assert.equal(git('log', '-1', '--format=%s'), 'new two');
});

test('reword messages survive a conflict and rebase continuation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'commit-reword-conflict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'file'), 'base\n'); git('add', 'file'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'file'), 'one\n'); git('commit', '-qam', 'one'); const one = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'file'), 'two\n'); git('commit', '-qam', 'two'); const two = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'other'), 'three'); git('add', 'other'); git('commit', '-qm', 'three'); const three = git('rev-parse', 'HEAD');
  const action = { type: 'interactiveRebase' as const, upstream: base, steps: [
    { commit: three, action: 'reword', message: 'new three' },
    { commit: two, action: 'reword', message: 'new two\n\nbody' },
    { commit: one, action: 'reword', message: 'new one' }
  ] as const };
  const run = () => executeCommitAction(dir, { ...action, steps: [...action.steps] }, async () => true);
  await assert.rejects(run());
  await writeFile(join(dir, 'file'), 'two\n'); git('add', 'file');
  assert.throws(() => git('rebase', '--continue'));
  await writeFile(join(dir, 'file'), 'one\n'); git('add', 'file'); git('rebase', '--continue');
  assert.deepEqual(git('log', '--reverse', '--format=%s', `${base}..HEAD`).split('\n'), ['new three', 'new two', 'new one']);
  assert.equal(git('log', '-1', '--format=%B', 'HEAD~1'), 'new two\n\nbody');
  await assert.rejects(access(join(dir, '.git', 'rebase-merge')));
  git('reset', '--hard', three);
  await assert.rejects(run());
  git('rebase', '--skip');
  assert.deepEqual(git('log', '--reverse', '--format=%s', `${base}..HEAD`).split('\n'), ['new three', 'new one']);
  git('reset', '--hard', three);
  await assert.rejects(run());
  git('rebase', '--abort');
  assert.equal(git('rev-parse', 'HEAD'), three);
  await assert.rejects(access(join(dir, '.git', 'rebase-merge')));
});
test('interactive rebase keeps Git-generated autosquash and update-ref instructions with autostash', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'preview-rebase-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  const commit = async (name: string, subject: string) => {
    await writeFile(join(dir, name), subject);
    git('add', name);
    git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  };
  const upstream = await commit('base', 'base');
  const topic = await commit('topic', 'topic');
  git('branch', 'side');
  const fixup = await commit('fix', 'fixup! topic');
  await writeFile(join(dir, 'base'), 'local');
  await executeCommitAction(dir, { type: 'interactiveRebase', upstream,
    flags: ['--update-refs', '--autostash', '--autosquash'],
    steps: [{ commit: topic, action: 'pick' }, { commit: fixup, action: 'pick' }] }, async () => true);
  assert.equal(git('rev-list', '--count', upstream + '..HEAD'), '1');
  assert.equal(git('rev-parse', 'side'), git('rev-parse', 'HEAD'));
  assert.match(git('diff'), /\+local/);
});

test('autosquash retains a merge and restores tracked worktree edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'merge-fixup-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const git = (...args: string[]) => execFileSync('git', args, {cwd:dir, encoding:'utf8'}).trim();
  git('init','-qb','main');
  git('config','user.name','Test');
  git('config','user.email','a@example.org');
  git('config','commit.gpgsign','false');
  const save = async (name: string) => {
    await writeFile(join(dir,name), name);
    git('add',name);
    git('commit','-qm',name);
  };
  await save('base');
  await save('target');
  const target = git('rev-parse','HEAD');
  git('checkout','-qb','side');
  await save('side');
  git('checkout','-q','main');
  await save('other');
  git('merge','--no-ff','-qm','merge','side');
  await writeFile(join(dir,'target'),'fixed');
  git('add','target');
  await writeFile(join(dir,'other'),'dirty');
  await executeCommitAction(dir, {type:'fixupAndAutosquash', target, mode:'preserve'}, async () => true);
  assert.equal(git('rev-list','--count','--merges','HEAD'),'1');
  assert.equal(git('show','HEAD:target'),'fixed');
  assert.match(git('diff'),/dirty/);
});
