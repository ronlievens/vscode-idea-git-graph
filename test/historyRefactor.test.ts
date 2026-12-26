import { planRebase } from '../src/rebasePlan';
import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GitService } from '../src/gitService';
import { refactorHistory } from '../src/historyRefactor';
import { executeCommitAction } from '../src/commitActions';
import { publishedWarning } from '../src/published';

function fixture(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), 'history-test-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.org');
  git('config', 'commit.gpgsign', 'false');
  function commit(file: string, value: string, subject: string) {
    writeFileSync(join(repo, file), value);
    git('add', file);
    git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  }
  const lines = Array.from({ length: 25 }, (_, i) => String(i)).join('\n');
  const base = commit('file', lines, 'base');
  const earlier = commit('other', 'before', 'earlier');
  const source = commit('file', lines.replace(/^0/, 'first').replace(/24$/, 'last'), 'source');
  const later = commit('other', 'after', 'later');
  const tree = git('write-tree');
  function extract(destination: string, hash = later, file?: string) {
    const window = {
      showQuickPick: async (items: any[], opts?: { canPickMany: boolean }) => opts?.canPickMany ? [items[file ? 0 : 1]] :
        items.find(item => item.destination === destination || item.hash === hash),
      showInputBox: async () => 'extracted',
      showWarningMessage: async () => 'Rewrite history'
    };
    return refactorHistory(window as unknown as typeof import('vscode').window, new GitService(repo), source, file);
  }
  return { repo, git, commit, base, earlier, source, later, tree, extract };
}

for (const destination of ['before', 'after', 'worktree', 'earlier', 'later']) {
  test('extract older hunk to ' + destination, async t => {
    const { git, extract, tree, earlier, later } = fixture(t);
    const move = ['earlier', 'later'].includes(destination);
    await extract(move ? 'move' : destination, destination === 'earlier' ? earlier : later);
    const source = git('log', '-1', '--format=%H', '--grep=^source$');
    assert.doesNotMatch(git('show', source), /\+first/);
    assert.match(git('show', source), /\+last/);
    if (destination === 'worktree') {
      assert.match(git('diff'), /\+first/);
      assert.equal(git('diff', '--cached'), '');
      git('add', 'file');
    } else {
      const target = git('log', '-1', '--format=%H', '--grep=^' + (move ? destination : 'extracted') + '$');
      assert.match(git('show', target), /\+first/);
      if (!move) assert.equal(git('rev-parse', (destination === 'before' ? source : target) + '^'), destination === 'before' ? target : source);
      assert.equal(git('status', '--porcelain'), '');
    }
    assert.equal(git('write-tree'), tree);
  });
}

test('dependent later change blocks move before updating refs', async t => {
  const { git, commit, extract } = fixture(t);
  const tip = commit('file', git('show', 'HEAD:file').replace('first', 'dependent'), 'conflict');
  await assert.rejects(extract('move', tip), /conflict/i);
  assert.equal(git('rev-parse', 'HEAD'), tip);
  assert.equal(git('status', '--porcelain'), '');
});

test('remote reachability warns for rewritten ancestors and allows cancellation', async t => {
  const { repo, git, source, earlier, later } = fixture(t);
  git('update-ref', 'refs/remotes/origin/shared', source);
  assert.equal(await publishedWarning(repo, later), '');
  assert.equal(await executeCommitAction(repo, { type: 'drop', target: earlier }, async message => {
    assert.match(message, /origin\/shared.*--force-with-lease/);
    return false;
  }), false);
  assert.equal(git('rev-parse', 'HEAD'), later);
});

for (const mode of ['preserve', 'flatten'] as const) test('interactive rebase can ' + mode + ' merges', async t => {
  const { repo, git, earlier, commit } = fixture(t);
  git('checkout', '-qb', 'side', earlier);
  commit('side', 'side', 'side');
  git('checkout', '-q', 'main');
  git('merge', '--no-ff', '-qm', 'merge', 'side');
  const tree = git('write-tree');
  const steps = git('rev-list', '--reverse', '--topo-order', '--no-merges', earlier + '..HEAD').split('\n')
    .map(commit => ({ commit, action: 'pick' as const }));
  await executeCommitAction(repo, { type: 'interactiveRebase', upstream: earlier, mode, steps }, async () => true);
  assert.equal(git('rev-list', '--count', '--merges', 'HEAD'), mode === 'preserve' ? '1' : '0');
  assert.equal(git('write-tree'), tree);
});

test('file selection extracts all hunks and retains an empty source', async t => {
  const { git, extract, later } = fixture(t);
  await extract('worktree', later, 'file');
  assert.match(git('diff'), /\+first[\s\S]*\+last/);
  assert.equal(git('diff', 'HEAD~2', 'HEAD~1'), '');
  assert.equal(git('diff', '--cached'), '');
});

test('preview links autosquash targets and updates the resulting order', async t => {
  const { repo, commit, base, earlier } = fixture(t);
  commit('fix', 'fix', 'fixup! earlier');
  const head = commit('squash', 'squash', 'squash! earlier');
  let first = true;
  const window = {
    showQuickPick: async (items: { label: string; description?: string }[]) => {
      if (first) {
        first = false;
        assert.ok(items[3].description?.endsWith('→ ' + earlier.slice(0, 9)));
        return items.find(item => item.label === 'Apply Autosquash');
      }
      assert.match(items[1].label, /↳ 1 +fixup/);
      assert.match(items[2].label, /↳ 1 +squash/);
      return items.find(item => item.label === 'Review and run rebase');
    }
  };
  const plan = await planRebase(window as unknown as typeof import('vscode').window, repo, base, head);
  assert.deepEqual(plan?.steps.map(step => step.action), ['pick', 'fixup', 'squash', 'pick', 'pick']);
});
