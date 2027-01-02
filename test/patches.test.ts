import { registerConflictHandler } from '../src/gitProcess';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPatchAutomatically, applyPatch, changesPatch, checkPatch, commitsPatch, localChanges } from '../src/patches';

type Cleanup = { after(fn: () => unknown): void };

async function repository(t: Cleanup) {
  const dir = await mkdtemp(join(tmpdir(), 'git patch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com'); git('config', 'commit.gpgsign', 'false');
  const write = (name: string, content: string | Buffer) => writeFile(join(dir, name), content);
  const read = (name: string) => readFile(join(dir, name));
  const commit = async (name: string, content: string) => { await write(name, content); git('add', name); git('commit', '-qm', content.trim()); return git('rev-parse', 'HEAD'); };
  return { dir, git, write, read, commit };
}

async function patchFile(t: Cleanup, content: Buffer | string) {
  const dir = await mkdtemp(join(tmpdir(), 'git-patch-file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'a change.patch');
  await writeFile(file, content);
  return file;
}

test('local changes patches separate staged and unstaged work and keep bytes intact', async t => {
  const { dir, git, write, read, commit } = await repository(t);
  await commit('staged', 'old\n');
  await commit('unstaged', 'before\n');
  const bytes = Buffer.from([0, 255, 1, 254]);
  await write('staged', Buffer.from('caf\xe9\n', 'latin1'));
  await write('binary', bytes);
  git('add', 'staged', 'binary');
  await write('unstaged', 'after\n');
  await write('untracked', 'x');
  assert.deepEqual(await localChanges(dir), { tracked: true, untracked: true, conflicted: false });
  const [all, staged, unstaged] = await Promise.all([changesPatch(dir, 'all'), changesPatch(dir, 'staged'), changesPatch(dir, 'unstaged')]);
  assert.ok(!staged.includes('b/unstaged') && staged.includes('b/binary'));
  assert.ok(unstaged.includes('b/unstaged') && !unstaged.includes('b/binary'));
  assert.ok(!all.includes('untracked'));
  git('reset', '-q', '--hard'); git('clean', '-qfd');
  await applyPatch(dir, await patchFile(t, all));
  assert.deepEqual(await read('staged'), Buffer.from('caf\xe9\n', 'latin1'));
  assert.deepEqual(await read('binary'), bytes);
  assert.equal((await read('unstaged')).toString(), 'after\n');
});

test('all changes can be patched before the first commit', async t => {
  const { dir, git, write } = await repository(t);
  await write('new', 'content\n');
  git('add', 'new');
  assert.match((await changesPatch(dir, 'all')).toString(), /\+content/);
});

test('commit patches support a root commit and a selection, and can be applied', async t => {
  const { dir, git, read, commit } = await repository(t);
  const root = await commit('file', 'one\n');
  const second = await commit('file', 'two\n');
  const single = (await commitsPatch(dir, [root])).toString();
  assert.match(single, /Subject: \[PATCH\] one/);
  assert.ok(!single.includes('Subject: [PATCH] two'));
  const both = await commitsPatch(dir, [second, root]);
  git('rm', '-q', 'file'); git('commit', '-qm', 'remove');
  await applyPatch(dir, await patchFile(t, both));
  assert.equal((await read('file')).toString(), 'two\n');
});

test('a conflicting patch changes nothing until a 3-way merge or rejects is chosen', async t => {
  const { dir, git, read, commit } = await repository(t);
  const base = await commit('file', 'base\n');
  const theirs = await commit('file', 'theirs\n');
  const file = await patchFile(t, await commitsPatch(dir, [theirs]));
  git('reset', '-q', '--hard', base);
  await commit('file', 'ours\n');
  await assert.rejects(applyPatch(dir, file), /patch does not apply|patch failed/);
  assert.equal((await read('file')).toString(), 'ours\n');
  await assert.rejects(applyPatch(dir, file, 'reject'));
  assert.match((await read('file.rej')).toString(), /theirs/);
  // --reject can rewrite the unchanged file. Refresh its index stat data before --3way.
  git('update-index', '--refresh');
  await assert.rejects(applyPatch(dir, file, '3way'));
  assert.equal((await localChanges(dir)).conflicted, true);
  await assert.rejects(checkPatch(dir, await patchFile(t, 'not a patch')));
});

test('source control patch commands create, apply and report a clean tree', async t => {
  const { dir, git, write, read, commit } = await repository(t);
  await commit('file', 'old\n');
  const patchPath = await patchFile(t, '');
  const commands = new Map<string, () => Promise<void>>();
  const info: string[] = [], errors: string[] = [];
  let refreshed = 0;
  const native = { rootUri: { scheme: 'file', fsPath: dir }, status: async () => { refreshed++; } };
  const vscode = {
    SymbolKind: {}, languages: { registerCodeLensProvider: () => ({ dispose() {} }) },
    commands: { executeCommand: async () => {}, registerCommand: (id: string, fn: () => Promise<void>) => { commands.set(id, fn); return { dispose() {} }; } },
    workspace: { isTrusted: true, textDocuments: [], fs: { writeFile: async (uri: { fsPath: string }, data: Uint8Array) => writeFile(uri.fsPath, data) }, registerTextDocumentContentProvider: () => ({ dispose() {} }) },
    window: {
      showQuickPick: async (items: unknown[]) => items[0],
      showSaveDialog: async () => ({ fsPath: patchPath }),
      showOpenDialog: async () => [{ fsPath: patchPath }],
      showInformationMessage: async (message: string) => { info.push(message); },
      showErrorMessage: async (message: string) => { errors.push(message); },
    },
    Uri: { joinPath: (_base: unknown, name: string) => ({ fsPath: join(dir, name) }) },
  };
  const loader = Module as unknown as { _load: (...args: any[]) => any };
  const original = loader._load;
  try {
    loader._load = function (id: string, ...args: any[]) {
      if (id === 'vscode') return { ...vscode, l10n: { t: (message: string) => message } };
      if (id === './prReview/reviewSession') return { ReviewSessionStore: class {}, registerReviewRevisionProvider() {} };
      if (id === './prReview/commentController') return { registerReviewComments: () => ({}) };
      if (id === './prReview/reviewTreeView') return { registerReviewTreeView() {} };
      if (id === './gitApi' || id === '../gitApi') return { getGitRepositories: async () => [native], errorMessage: (error: Error) => error.message };
      if (id === './commitViews') return { registerCommitViews() {} };
      if (id === './operationIndicator') return { registerOperationIndicator: () => () => {} };
      if (id === './branchCompare') return { registerBranchCompare() {} };
      if (id === './explorerActions') return { registerExplorerActions() {} };
      if (id === './editorBlame') return { registerEditorBlame() { return {}; } };
      return original.call(this, id, ...args);
    };
    delete require.cache[require.resolve('../src/extension')];
    require('../src/extension').activate({ subscriptions: [], extensionUri: '/extension' });
    await commands.get('ideaGitGraph.createPatch')!();
    assert.match(info.at(-1)!, /clean/);
    await write('file', 'new\n');
    await commands.get('ideaGitGraph.createPatch')!();
    git('restore', 'file');
    await commands.get('ideaGitGraph.applyPatch')!();
  } finally { loader._load = original; }
  assert.equal((await read('file')).toString(), 'new\n');
  assert.equal(refreshed, 1);
  assert.deepEqual(errors, []);
});

test('automatic three-way conflict opens the wizard without replaying rejects', async t => {
  const { dir, git, commit } = await repository(t);
  const base = await commit('file', 'base\n');
  const theirs = await commit('file', 'theirs\n');
  const patch = await patchFile(t, await commitsPatch(dir, [theirs]));
  git('reset', '--hard', base);
  await commit('file', 'ours\n');
  const opened: string[] = [];
  const handler = registerConflictHandler(async root => { opened.push(root); });
  t.after(() => handler.dispose());
  assert.equal(await applyPatchAutomatically(dir, patch), 'conflicts');
  assert.deepEqual(opened, [dir]);
  assert.equal((await localChanges(dir)).conflicted, true);
});

test('missing preimage writes rejects for a patch without blob IDs', async t => {
  const { dir, commit, read } = await repository(t);
  await commit('file', 'ours\n');
  const patch = await patchFile(t, '--- a/file\n+++ b/file\n@@ -1 +1 @@\n-base\n+theirs\n');
  await assert.rejects(applyPatchAutomatically(dir, patch));
  assert.match(String(await read('file.rej')), /theirs/);
});

test('shifted context applies without staging changes', async t => {
  const { dir, commit, git, write, read } = await repository(t);
  const base = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';
  await commit('file', base);
  const changed = base.replace('5', 'five');
  await write('file', changed);
  const file = await patchFile(t, await changesPatch(dir, 'all'));
  await write('file', 'prefix\n' + base);
  assert.equal(await applyPatchAutomatically(dir, file), 'plain');
  assert.equal(String(await read('file')), 'prefix\n' + changed);
  assert.equal(git('diff', '--cached'), '');
});

test('patch validation rejects paths outside the worktree', async t => {
  const { dir } = await repository(t);
  const file = await patchFile(t, '--- /dev/null\n+++ b/../outside\n@@ -0,0 +1 @@\n+text\n');
  await assert.rejects(checkPatch(dir, file));
  await assert.rejects(applyPatch(dir, file));
});
