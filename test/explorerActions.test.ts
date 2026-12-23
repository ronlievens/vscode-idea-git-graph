import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import Module from 'node:module';

test('explorer actions use the selected repository and protect unrelated changes', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'explorer-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a'), 'old'); await writeFile(join(dir, 'b'), 'old');
  git('add', '.'); git('commit', '-qm', 'initial');
  await writeFile(join(dir, 'a'), 'new'); await writeFile(join(dir, 'b'), 'staged'); git('add', 'b');
  const handlers: Record<string, (...args: any[]) => Promise<void>> = {};
  const errors: string[] = [];
  const messages: any[] = [];
  const executed: any[][] = [];
  let title = '', receive: (message: any) => Promise<void> = async () => {};
  let trusted = true, confirmed = false, refreshes = 0;
  let input: string | undefined = 'selected only';
  let extensionAvailable = true, enabled = true, active = true, activations = 0, failAdd = false;
  let picked: any;
  const repo = { rootUri: { fsPath: dir }, status: async () => { refreshes++; }, add: async () => { if (failAdd) throw new Error('add failed'); }, push: async () => { throw new Error('push failed'); }, pull: async () => {}, fetch: async () => {} };
  const api = { repositories: [repo], getRepository: (uri: { fsPath: string }) => uri.fsPath === dir || uri.fsPath.startsWith(dir + '/') ? repo : null };
  const extension = { get isActive() { return active; }, get exports() { return { enabled, getAPI: () => api }; }, activate: async () => { activations++; return { enabled, getAPI: () => api }; } };
  const mock = {
    Uri: { isUri: (value: any) => value && typeof value.fsPath === 'string', parse: (value: string) => ({ scheme: new URL(value).protocol.slice(0, -1), fsPath: decodeURIComponent(new URL(value).pathname) }), file: (fsPath: string) => ({ scheme: 'file', fsPath }), from: (value: any) => value },
    commands: { registerCommand: (id: string, handler: (...args: any[]) => Promise<void>) => { handlers[id] = handler; return { dispose() {} }; }, executeCommand: async (...args: any[]) => { executed.push(args); } },
    extensions: { getExtension: () => extensionAvailable ? extension : undefined },
    workspace: { get isTrusted() { return trusted; }, textDocuments: [] as any[], openTextDocument: async (value: unknown) => value },
    ViewColumn: { Active: 1 },
    window: { createWebviewPanel: (_type: string, name: string) => { title = name; return { onDidDispose() {}, webview: { html: '', onDidReceiveMessage: (handler: typeof receive) => { receive = handler; }, postMessage: (message: any) => { messages.push(message); } } }; }, showInputBox: async () => input, showQuickPick: async (items: any[]) => typeof picked === 'number' ? items[picked] : undefined, showTextDocument: async (value: any) => { messages.push(value); }, showWarningMessage: async (_message: string, _options: unknown, yes: string) => confirmed ? yes : undefined, showErrorMessage: async (message: string) => { errors.push(message); } },
    l10n: { t: (message: string, ...args: string[]) => message.replace(/\{(\d+)\}/g, (_: string, i: string) => args[Number(i)]) },
  };
  const loader = Module as unknown as { _load: (...args: any[]) => any };
  const original = loader._load;
  loader._load = function (id: string, ...args: any[]) { return id === 'vscode' ? mock : original.call(this, id, ...args); };
  t.after(() => { loader._load = original; });
  const { registerExplorerActions } = await import('../src/explorerActions');
  const subscriptions: unknown[] = [];
  registerExplorerActions({ subscriptions } as any);
  assert.equal(subscriptions.length, 23);
  const uri = { scheme: 'file', fsPath: join(dir, 'a') };
  await handlers['ideaGitGraph.explorer.add']({ uri: `file://${uri.fsPath}` });
  assert.equal(refreshes, 1);
  await handlers['ideaGitGraph.explorer.commit'](uri);
  await handlers['ideaGitGraph.explorer.history'](uri);
  assert.equal(title, 'History: a');
  await receive({ type: 'ready' });
  assert.equal(messages[0].commits[0].subject, 'selected only');
  await mkdir(join(dir, 'folder'));
  await handlers['ideaGitGraph.explorer.history']({ scheme: 'file', fsPath: join(dir, 'folder') });
  assert.equal(title, 'History: a');
  assert.match(errors.pop() ?? '', /select a file.*not a folder/i);
  assert.equal(git('show', 'HEAD:a'), 'new');
  assert.equal(git('show', 'HEAD:b'), 'old');
  assert.equal(git('show', ':b'), 'staged');
  await writeFile(uri.fsPath, 'discard');
  await handlers['ideaGitGraph.explorer.rollback'](uri);
  assert.equal(await readFile(uri.fsPath, 'utf8'), 'discard');
  confirmed = true;
  await handlers['ideaGitGraph.explorer.rollback'](uri);
  assert.equal(await readFile(uri.fsPath, 'utf8'), 'new');
  assert.equal(git('show', ':b'), 'staged');
  assert.equal(refreshes, 3);
  trusted = false;
  await handlers['ideaGitGraph.explorer.add'](uri);
  trusted = true;
  await handlers['ideaGitGraph.explorer.add']({ scheme: 'file', fsPath: '/outside' });
  await handlers['ideaGitGraph.explorer.add'](uri, [uri, uri]);
  assert.equal(errors.length, 3);
  assert.equal(refreshes, 3);

  const run = (action: string, ...args: any[]) => handlers[`ideaGitGraph.explorer.${action}`](...args);
  const expectError = async (action: string, expected: RegExp, ...args: any[]) => {
    const before = errors.length;
    await run(action, ...args);
    assert.equal(errors.length, before + 1);
    assert.match(errors[errors.length - 1], expected);
  };

  extensionAvailable = false;
  await expectError('diff', /extension is unavailable/i, uri);
  await run('clone');
  assert.deepEqual(executed.pop(), ['git.clone']);
  trusted = false;
  await expectError('clone', /trusted workspace/i);
  trusted = true; extensionAvailable = true; enabled = false;
  await expectError('diff', /extension is disabled/i, uri);
  enabled = true; active = false;
  await run('fetch');
  assert.equal(activations, 1);
  active = true;

  await expectError('add', /local file or folder/i, { nonsense: true });
  await expectError('add', /local file or folder/i, { scheme: 'https', fsPath: '/a' });
  await expectError('add', /no git repository for the selected item/i, { scheme: 'file', fsPath: '/outside' });
  await expectError('add', /select a file or folder within/i);
  await expectError('history', /select a file, not a folder/i, { scheme: 'file', fsPath: dir });
  const originalGetRepository = api.getRepository;
  api.getRepository = () => repo;
  await expectError('add', /outside the repository/i, { scheme: 'file', fsPath: join(dir, '..', 'outside') });
  api.getRepository = originalGetRepository;

  failAdd = true;
  const beforeFailure = refreshes;
  await expectError('add', /add failed/i, uri);
  await expectError('push', /push failed/i);
  assert.equal(refreshes, beforeFailure + 2);
  failAdd = false;

  input = undefined;
  const beforeCancel = refreshes;
  await run('commit', uri);
  await run('compareRevision', uri);
  assert.equal(refreshes, beforeCancel);
  input = '  ';
  await expectError('commit', /invalid commit message/i, uri);
  input = 'bad\0message';
  await expectError('commit', /invalid commit message/i, uri);
  input = 'not-a-revision';
  await expectError('compareRevision', /git action failed/i, uri);

  mock.workspace.textDocuments.push({ isDirty: true, uri });
  await expectError('rollback', /unsaved files/i, uri);
  mock.workspace.textDocuments.length = 0;
  await run('diff', uri);
  const diff = executed.pop()!;
  assert.equal(diff[0], 'vscode.diff');
  assert.equal(diff[1].scheme, 'idea-git-graph');
  assert.deepEqual(JSON.parse(diff[1].query), { repository: dir, revision: git('rev-parse', 'HEAD'), path: 'a' });
  assert.equal(diff[2], uri);
  await run('currentRevision', uri);
  assert.equal(messages[messages.length - 1].scheme, 'idea-git-graph');
  await run('blame', uri);
  assert.match(messages[messages.length - 1].content, /new/);
  picked = undefined;
  await run('compareRef', uri);
  picked = 0;
  await run('compareRef', uri);
  assert.equal(executed.pop()![0], 'vscode.diff');

  api.repositories.length = 0;
  await expectError('fetch', /no git repository available/i);
  const expectedErrorCount = errors.length;
  api.repositories.push(repo, repo);
  picked = undefined;
  const beforePick = refreshes;
  await run('fetch');
  assert.equal(refreshes, beforePick);
  picked = 1;
  await run('pull');
  assert.equal(refreshes, beforePick + 1);
  api.repositories.pop();

  input = 'test-branch';
  await run('newBranch');
  assert.equal(git('rev-parse', '--verify', 'refs/heads/test-branch'), git('rev-parse', 'HEAD'));
  input = undefined;
  const beforeBranchCancel = refreshes;
  await run('newBranch');
  await run('reset');
  assert.equal(refreshes, beforeBranchCancel);
  picked = 0; confirmed = false;
  await run('branches');
  assert.equal(refreshes, beforeBranchCancel);
  confirmed = true;
  await run('branches');
  assert.equal(refreshes, beforeBranchCancel + 1);
  assert.equal(errors.length, expectedErrorCount);
});