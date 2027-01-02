import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorMessage } from '../src/gitApi';
import { GitService } from '../src/gitService';
import { createRefActions } from '../src/refActions';

async function repository(t: { after(fn: () => unknown): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'git-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  const commit = async (name: string) => { await writeFile(join(dir, name), name); git('add', name); git('commit', '-qm', name); return git('rev-parse', 'HEAD'); };
  await commit('base');
  return { dir, git, commit };
}

test('native Git API errors include stderr', () => {
  assert.equal(errorMessage(Object.assign(new Error('Failed to execute git'), { stderr: 'rejected\n' })), 'Failed to execute git: rejected');
  assert.equal(errorMessage(Object.assign(new Error('other'), { stderr: 'x' })), 'other');
});

test('stash drop is aborted when the stash list changes during confirmation', async t => {
  const { dir, git } = await repository(t);
  const stash = async (message: string) => { await writeFile(join(dir, 'base'), message); git('stash', 'push', '-qm', message); };
  await stash('first');
  const errors: string[] = [];
  const workflow = createRefActions(new GitService(dir), () => {}, {
    input: async () => undefined, pick: async () => undefined,
    confirm: async () => { await stash('second'); return true; },
    error: async message => { errors.push(message); },
  });
  assert.equal(await workflow.run('stashDrop', 'stash@{0}'), false);
  assert.equal(git('stash', 'list').split('\n').length, 2);
  assert.match(errors[0], /stash/i);
});

test('graph reload keeps loaded pages and patch export rejects merge commits', async t => {
  const { dir, git, commit } = await repository(t);
  git('switch', '-qc', 'side'); await commit('side'); git('switch', '-q', '-');
  await commit('main'); git('merge', '-q', '--no-ff', '-m', 'merge', 'side');
  const merge = git('rev-parse', 'HEAD');
  for (let i = 0; i < 25; i++) git('commit', '-q', '--allow-empty', '-m', `empty ${i}`);
  const states: any[] = [], errors: string[] = [];
  let receive: (message: any) => Promise<void> = async () => {};
  let written = false;
  const native = { rootUri: { scheme: 'file', fsPath: dir }, state: { onDidChange: () => ({ dispose() {} }), indexChanges: [], workingTreeChanges: [], untrackedChanges: [] }, status: async () => {} };
  const commands = new Map<string, unknown>();
  const vscode = {
    SymbolKind: {}, languages: { registerCodeLensProvider: () => ({ dispose() {} }) },
    commands: { executeCommand: async () => {}, registerCommand: (id: string, fn: unknown) => { commands.set(id, fn); return { dispose() {} }; } },
    workspace: { onDidChangeConfiguration: () => ({ dispose() {} }), isTrusted: true, fs: { writeFile: async () => { written = true; } }, registerTextDocumentContentProvider: () => ({ dispose() {} }), getConfiguration: () => ({ get: () => 20 }) },
    window: { createWebviewPanel: () => ({ webview: { asWebviewUri: (uri: unknown) => uri, cspSource: 'test', html: '', postMessage: async (message: any) => { if (message.type === 'state') states.push(message.state); }, onDidReceiveMessage: (fn: typeof receive) => { receive = fn; return { dispose() {} }; } }, onDidDispose() {}, onDidChangeViewState() {}, reveal() {} }), showSaveDialog: async () => 'patch', showErrorMessage: async (message: string) => { errors.push(message); }, withProgress: async (_options: unknown, task: () => unknown) => task() },
    Uri: { joinPath: (...parts: string[]) => parts.join('/') }, ViewColumn: { One: 1 }, ProgressLocation: { Window: 10 },
  };
  const loader = Module as unknown as { _load: (...args: any[]) => any };
  const original = loader._load;
  try {
    loader._load = function (id: string, ...args: any[]) {
      if (id === 'vscode') return { ...vscode, l10n: { t: (message: string) => message } };
      if (id === './prReview/reviewSession') return { ReviewSessionStore: class {}, registerReviewRevisionProvider() {} };
      if (id === './prReview/commentController') return { registerReviewComments: () => ({}) };
      if (id === './prReview/reviewTreeView') return { registerReviewTreeView() {} };
      if (id === './gitApi' || id === '../gitApi') return { errorMessage, getGitRepositories: async () => [native], getGitRepository: async () => undefined };
      if (id === './commitViews') return { registerCommitViews() {} };
      if (id === './operationIndicator') return { registerOperationIndicator: () => () => {} };
      if (id === './branchCompare') return { registerBranchCompare() {} };
      if (id === './explorerActions') return { registerExplorerActions() {} };
      if (id === './editorBlame') return { registerEditorBlame() { return {}; } };
      return original.call(this, id, ...args);
    };
    delete require.cache[require.resolve('../src/extension')];
    require('../src/extension').activate({ workspaceState: { get() {}, async update() {} }, subscriptions: [], extensionUri: '/extension' });
    await (commands.get('ideaGitGraph.open') as () => Promise<void>)();
    await receive({ type: 'refresh' });
    await receive({ type: 'loadMore' });
    const loaded = states.at(-1).commits.length;
    assert.ok(loaded > 20);
    await receive({ type: 'refresh' });
    assert.equal(states.at(-1).commits.length, loaded);
    await receive({ type: 'filter', filters: { text: 'empty' } });
    assert.equal(states.at(-1).commits.length, 20);
    await receive({ type: 'action', action: 'createPatch', hashes: [merge] });
  } finally { loader._load = original; }
  assert.equal(written, false);
  assert.match(errors.at(-1)!, /Merge commits/);
});

test('an unmerged branch is only removed when deletion is forced', async t => {
  const { dir, git, commit } = await repository(t);
  git('switch', '-qc', 'feature/one'); await commit('unmerged'); git('switch', '-q', '-');
  const service = new GitService(dir);
  await assert.rejects(service.action('deleteBranch', 'feature/one'), /not fully merged/);
  assert.equal(await service.isMerged('feature/one'), false);
  await service.action('deleteBranch', 'feature/one', 'force');
  assert.equal(git('branch', '--list', 'feature/one'), '');
});
