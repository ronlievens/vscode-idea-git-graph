import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { CommitAction, executeCommitAction, runCommitActionWorkflow } from '../src/commitActions';

const yes = async () => true;

async function repository(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "commit-actions ' extra-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' }
  }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  const commit = async (name: string) => {
    await writeFile(join(dir, name), name);
    git('add', '--', name);
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  return { dir, git, commit };
}

test('invalid inputs do not request confirmation or change HEAD', async t => {
  const { dir, git, commit } = await repository(t);
  const head = await commit('base');
  let confirmations = 0;
  const confirm = async () => { confirmations++; return true; };
  for (const target of ['', '-option', 'HEAD\0suffix', 'nonexistent']) {
    await assert.rejects(executeCommitAction(dir, { type: 'cherryPick', target }, confirm));
  }
  await assert.rejects(executeCommitAction('', { type: 'undo', target: head }, confirm), /Invalid repository/);
  await assert.rejects(executeCommitAction(`${dir}\0`, { type: 'undo', target: head }, confirm), /Invalid repository/);
  await assert.rejects(executeCommitAction(dir, { type: 'reset', target: head, mode: 'bad' } as unknown as CommitAction, confirm), /Invalid reset mode/);
  await assert.rejects(executeCommitAction(dir, { type: 'unknown' } as unknown as CommitAction, confirm), /Unsupported/);
  await assert.rejects(executeCommitAction(dir, { type: 'undo', target: head }, confirm), /exactly one parent/);
  assert.equal(confirmations, 0);
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('reset modes preserve or discard index and worktree as requested', async t => {
  for (const mode of ['soft', 'mixed', 'hard', 'keep'] as const) {
    await t.test(mode, async t => {
      const { dir, git, commit } = await repository(t);
      const base = await commit('base');
      await commit('added');
      assert.equal(await executeCommitAction(dir, { type: 'reset', target: base, mode }, yes), true);
      assert.equal(git('rev-parse', 'HEAD'), base);
      assert.equal(git('status', '--porcelain'), mode === 'soft' ? 'A  added' : mode === 'mixed' ? '?? added' : '');
    });
  }
});

test('confirmation refusal and HEAD changes leave the requested operation unexecuted', async t => {
  const { dir, git, commit } = await repository(t);
  const base = await commit('base');
  const head = await commit('one');
  let prompt = '';
  assert.equal(await executeCommitAction(dir, { type: 'drop', target: head }, async message => { prompt = message; return false; }), false);
  assert.match(prompt, /drop/);
  assert.ok(prompt.includes(head));
  assert.equal(git('rev-parse', 'HEAD'), head);
  await assert.rejects(executeCommitAction(dir, { type: 'reset', target: base, mode: 'hard' }, async () => {
    git('commit', '--allow-empty', '-qm', 'concurrent');
    return true;
  }), /HEAD changed/);
  assert.equal(git('log', '-1', '--format=%s'), 'concurrent');
});

test('drop rejects unrelated targets and merge history', async t => {
  const { dir, git, commit } = await repository(t);
  const base = await commit('base');
  git('checkout', '-qb', 'side');
  const side = await commit('side');
  git('checkout', '-q', '--detach', base);
  await commit('main');
  await assert.rejects(executeCommitAction(dir, { type: 'drop', target: side }, yes));
  git('merge', '--no-ff', '-qm', 'merge', 'side');
  const merge = git('rev-parse', 'HEAD');
  await assert.rejects(executeCommitAction(dir, { type: 'drop', target: merge }, yes), /Merge commits/);
  await assert.rejects(executeCommitAction(dir, { type: 'drop', target: base }, yes), /Merge commits/);
  assert.equal(git('rev-parse', 'HEAD'), merge);
});

test('fixup and squash validate staging and autosquash working tree', async t => {
  for (const type of ['fixup', 'squash'] as const) {
    await t.test(type, async t => {
      const { dir, git, commit } = await repository(t);
      const base = await commit('base');
      await assert.rejects(executeCommitAction(dir, { type, target: base }, yes), /Staged changes/);
      await writeFile(join(dir, 'staged'), 'staged'); git('add', 'staged');
      await writeFile(join(dir, 'base'), 'unstaged');
      assert.equal(await executeCommitAction(dir, { type, target: base, autosquash: true }, async () => false), false);
      assert.equal(git('rev-parse', 'HEAD'), base);
      assert.equal(git('diff', '--cached', '--name-only'), 'staged');
      assert.equal(await executeCommitAction(dir, { type, target: base, autosquash: true }, yes), true);
      assert.equal(git('show', 'HEAD:staged'), 'staged');
      assert.equal(git('diff', '--name-only'), 'base');
      await writeFile(join(dir, 'staged'), 'again'); git('add', 'staged');
      assert.equal(await executeCommitAction(dir, { type, target: 'HEAD' }, yes), true);
      assert.match(git('log', '-1', '--format=%s'), new RegExp(`^${type}! base`));
      assert.equal(git('diff', '--name-only'), 'base');
    });
  }
});

test('interactive plans reject malformed and incomplete steps before confirmation', async t => {
  const { dir, git, commit } = await repository(t);
  const base = await commit('base'); const one = await commit('one'); const two = await commit('two');
  let confirmed = false;
  const confirm = async () => { confirmed = true; return true; };
  const run = (steps: unknown) => executeCommitAction(dir, { type: 'interactiveRebase', upstream: base, steps } as CommitAction, confirm);
  await assert.rejects(run([]), /exactly once/);
  await assert.rejects(run(null), /exactly once/);
  await assert.rejects(run([{ commit: one, action: 'pick' }, { commit: base, action: 'pick' }]), /exactly once/);
  await assert.rejects(run([{ commit: one, action: 'invalid' }, { commit: two, action: 'pick' }]), /Invalid rebase action/);
  for (const message of ['', '  ', 'bad\0message', undefined]) {
    await assert.rejects(run([{ commit: one, action: 'reword', message }, { commit: two, action: 'pick' }]), /valid message/);
  }
  await assert.rejects(run([{ commit: one, action: 'drop' }, { commit: two, action: 'squash' }]), /preceding pick/);
  assert.equal(confirmed, false);
  assert.equal(git('rev-parse', 'HEAD'), two);
});

test('interactive rebase can reorder and drop commits in a quoted repository path', async t => {
  const { dir, git, commit } = await repository(t);
  const base = await commit('base'); const one = await commit('one'); const two = await commit('two'); const three = await commit('three');
  await executeCommitAction(dir, { type: 'interactiveRebase', upstream: base, steps: [
    { commit: three, action: 'reword', message: 'renamed' },
    { commit: one, action: 'drop' },
    { commit: two, action: 'pick' }
  ] }, yes);
  assert.deepEqual(git('log', '--reverse', '--format=%s', `${base}..HEAD`).split('\n'), ['renamed', 'two']);
  assert.equal(git('status', '--porcelain'), '');
});

test('workflow handles cancellation, confirmation and edit stops', async t => {
  const { dir, git, commit } = await repository(t);
  const base = await commit('base'); const one = await commit('one');
  const choices: (string | undefined)[] = [];
  const inputs: (string | undefined)[] = [];
  const warnings: { message: string; modal: boolean }[] = [];
  let panelOperation: string | undefined;
  let approval: string | undefined;
  const vscode = {
    l10n: { t: (message: string, ...args: string[]) => message.replace(/\{(\d+)\}/g, (_, index: string) => args[Number(index)]) },
    window: {
      showQuickPick: async () => choices.shift(),
      showInputBox: async () => inputs.shift(),
      showWarningMessage: async (message: string, options: { modal: boolean }) => { warnings.push({ message, modal: options.modal }); return approval; }
    }
  };
  const Module = require('node:module');
  const original = Module._load;
  const loader = t.mock.method(Module, '_load', function(this: unknown, request: string, ...args: unknown[]) {
    if (request === './mergePanel') return {
      openMergePanel: async (_git: unknown, state: { operation: string }) => { panelOperation = state.operation; }
    };
    if (request === './commandPreview') return { operationDialog: async () => [] };
    return request === 'vscode' ? vscode : original.call(this, request, ...args);
  });
  t.after(() => loader.mock.restore());

  assert.equal(await runCommitActionWorkflow(dir, 'reset', base), false);
  assert.equal(await runCommitActionWorkflow(dir, 'fixup', base), false);
  assert.equal(await runCommitActionWorkflow(dir, 'interactiveRebase', base), false);
  choices.push('reword');
  assert.equal(await runCommitActionWorkflow(dir, 'interactiveRebase', base), false);
  assert.equal(warnings.length, 0);
  choices.push('hard');
  assert.equal(await runCommitActionWorkflow(dir, 'reset', base), false);
  assert.equal(git('rev-parse', 'HEAD'), one);
  assert.equal(warnings[0].modal, true);
  approval = 'Run';
  choices.push('edit');
  assert.equal(await runCommitActionWorkflow(dir, 'interactiveRebase', base), false);
  assert.equal(panelOperation, 'rebase');
  assert.equal(git('rev-parse', 'REBASE_HEAD'), one);
  git('rebase', '--abort');
  assert.equal(git('rev-parse', 'HEAD'), one);
  await assert.rejects(runCommitActionWorkflow(dir, 'interactiveRebase', '-invalid'), /Invalid revision/);
});
test('amend HEAD uses only the approved index and preserves the complete message', async t => {
  const { dir, git, commit } = await repository(t);
  const base = await commit('base');
  git('commit', '--allow-empty', '-qm', 'subject', '-m', 'body');
  const head = git('rev-parse', 'HEAD');
  const action = { type: 'amendHead', target: head } as const;
  await assert.rejects(executeCommitAction(dir, action, yes), /Stage changes/);
  await writeFile(join(dir, 'base'), 'staged');
  git('add', 'base');
  await writeFile(join(dir, 'base'), 'unstaged');
  await assert.rejects(executeCommitAction(dir, { ...action, target: base }, yes), /must be HEAD/);
  assert.equal(await executeCommitAction(dir, action, async () => false), false);
  assert.equal(git('rev-parse','HEAD'), head);
  await executeCommitAction(dir, action, async prompt => {
    assert.match(prompt, /^commit --amend --no-edit$/m);
    return true;
  });
  assert.equal(git('log', '-1', '--format=%B'), 'subject\n\nbody');
  assert.equal(git('show', 'HEAD:base'), 'staged');
  assert.match(git('diff'), /\+unstaged/);
  assert.equal(git('rev-parse','HEAD^'), base);
  git('add', 'base');
  const amended = git('rev-parse','HEAD');
  await assert.rejects(executeCommitAction(dir, { ...action, target: amended }, async () => {
    git('restore', '--staged', 'base');
    return true;
  }), /index changed/);
  assert.equal(git('rev-parse','HEAD'), amended);
});

test('move copies an unpublished commit before rewriting the source and rejects published or dirty history', async t => {
  const { moveCommit } = await import('../src/historyEdit');
  const { GitService } = await import('../src/gitService');
  const { dir, git, commit } = await repository(t);
  const service = new GitService(dir);
  const root = await commit('base');
  const branch = git('branch', '--show-current');
  const hash = await commit('move');
  const tip = await commit('keep');
  const window = { showQuickPick: async (items: any[]) => items[0], showInputBox: async () => 'destination',
    showWarningMessage: async () => 'Move Commit' } as any;
  const move = (id: string) => moveCommit(window, service, id, async () => {});
  await assert.rejects(move(root), /non-root/);
  git('update-ref', 'refs/remotes/origin/main', hash);
  await assert.rejects(move(hash), /remote-tracking/);
  git('update-ref', '-d', 'refs/remotes/origin/main');
  await writeFile(join(dir, 'dirty'), 'changes');
  await assert.rejects(move(hash), /clean/);
  await rm(join(dir, 'dirty'));
  assert.equal(git('rev-parse', 'HEAD'), tip);
  await move(hash);
  assert.equal(git('branch', '--show-current'), branch);
  assert.equal(git('ls-tree', '--name-only', 'HEAD'), 'base\nkeep');
  assert.equal(git('ls-tree', '--name-only', 'destination'), 'base\nmove');
});

test('split pauses with unstaged files, requires a first part and restores the original tree after replay', async t => {
  const { splitCommit, continueSplit } = await import('../src/historyEdit');
  const { GitService } = await import('../src/gitService');
  const { dir, git, commit } = await repository(t);
  const service = new GitService(dir);
  const base = await commit('base');
  await writeFile(join(dir, 'first'), 'first');
  git('add', 'first');
  const target = await commit('second');
  const tip = await commit('later');
  const resume = () => continueSplit(service, async () => {});
  assert.equal(await splitCommit({ showWarningMessage: async () => 'Split Commit' } as any, service, target), true);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('diff', '--cached', '--name-only'), '');
  const progress = await (await import('../src/reflogUndo')).recoveryState(new GitService(dir));
  assert.equal(progress.split, true);
  assert.equal(progress.original, tip);
  assert.ok(progress.todo.length);
  await assert.rejects(resume(), /first part/);
  git('add', 'first');
  git('commit', '-qm', 'part one');
  await assert.rejects(resume(), /stage or commit/);
  git('add', 'second');
  await resume();
  assert.equal(git('log', '-3', '--format=%s'), 'later\nsecond\npart one');
  assert.equal(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', tip + '^{tree}'));
  assert.equal(git('status', '--porcelain'), '');
  await assert.rejects(resume(), /No split/);
});
