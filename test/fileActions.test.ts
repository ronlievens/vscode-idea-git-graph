import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, rename, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import Module from 'node:module';
import { GitService } from '../src/gitService';
import { createFileActions } from '../src/fileActions';

test('stage and unstage treat pathspecs and option-like names literally', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-file-actions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const service = new GitService(dir);
  for (const name of ['*.txt', 'other.txt', '--help']) await writeFile(join(dir, name), name);
  await service.stageChanges(['*.txt', '--help'], true);
  assert.deepEqual(await service.status(), [
    { index: 'A', workingTree: ' ', path: '*.txt' },
    { index: 'A', workingTree: ' ', path: '--help' },
    { index: '?', workingTree: '?', path: 'other.txt' },
  ]);
  await service.unstageChanges(['*.txt', '--help']);
  assert.ok((await service.status()).every(entry => entry.index === '?' && entry.workingTree === '?'));
  for (const paths of [[], [''], ['other.txt', 'bad\0path']]) {
    await assert.rejects(service.stageChanges(paths, true), /valid path/);
    await assert.rejects(service.unstageChanges(paths), /valid path/);
  }
  assert.ok((await service.status()).every(entry => entry.index === '?'));
});

test('status preserves staged and working changes and rename paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-file-status-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  const service = new GitService(dir);
  await writeFile(join(dir, 'old name.txt'), 'original\n');
  await service.stageChanges(['old name.txt'], true);
  git('commit', '-qm', 'initial');
  await rename(join(dir, 'old name.txt'), join(dir, 'new name.txt'));
  await service.stageChanges(['old name.txt', 'new name.txt'], true);
  await writeFile(join(dir, 'new name.txt'), 'modified after staging\n');
  assert.deepEqual(await service.status(), [{ index: 'R', workingTree: 'M', path: 'new name.txt', originalPath: 'old name.txt' }]);
  await service.unstageChanges(['old name.txt', 'new name.txt']);
  assert.deepEqual(await service.status(), [
    { index: ' ', workingTree: 'D', path: 'old name.txt' },
    { index: '?', workingTree: '?', path: 'new name.txt' },
  ]);
  assert.equal(await readFile(join(dir, 'new name.txt'), 'utf8'), 'modified after staging\n');
});

test('restoreFile restores the chosen revision in index and working tree only for the selected path', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-file-restore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  const service = new GitService(dir);
  await writeFile(join(dir, 'file.txt'), 'old\n');
  await writeFile(join(dir, 'other.txt'), 'other\n');
  await service.stageChanges(['file.txt', 'other.txt'], true);
  git('commit', '-qm', 'old');
  const old = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'file.txt'), 'new\n');
  await service.stageChanges(['file.txt'], true);
  git('commit', '-qm', 'new');
  await writeFile(join(dir, 'file.txt'), 'staged\n');
  await writeFile(join(dir, 'other.txt'), 'untouched\n');
  await service.stageChanges(['file.txt'], true);
  await writeFile(join(dir, 'file.txt'), 'working\n');
  for (const path of ['../outside', '/absolute', 'folder\\file', '', 'bad\0path']) {
    await assert.rejects(service.restoreFile(old, path));
  }
  await assert.rejects(service.restoreFile('--help', 'file.txt'), /Invalid revision/);
  assert.equal(await readFile(join(dir, 'file.txt'), 'utf8'), 'working\n');
  assert.equal(git('show', ':file.txt'), 'staged');
  await service.restoreFile(old, 'file.txt');
  assert.equal(await readFile(join(dir, 'file.txt'), 'utf8'), 'old\n');
  assert.equal(git('show', ':file.txt'), 'old');
  assert.equal(await readFile(join(dir, 'other.txt'), 'utf8'), 'untouched\n');
  assert.deepEqual(await service.status(), [
    { index: 'M', workingTree: ' ', path: 'file.txt' },
    { index: ' ', workingTree: 'M', path: 'other.txt' },
  ]);
});

for (const type of ['cherryPick', 'revert'] as const) {
  test(`file action ${type} confirms, applies only selected changes and rejects unsafe requests`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'file-action-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    for (const name of ['selected.txt', 'other.txt']) await writeFile(join(dir, name), 'old\n');
    git('add', '--', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    for (const name of ['selected.txt', 'other.txt']) await writeFile(join(dir, name), 'new\n');
    git('add', '--', '.');
    git('commit', '-qm', 'change');
    const change = git('rev-parse', 'HEAD');
    if (type === 'cherryPick') git('reset', '--hard', base);

    let confirm = false, warnings = 0, refreshes = 0;
    const vscode = {
      workspace: { textDocuments: [] },
      window: { showWarningMessage: async (_message: string, options: { modal: boolean }, action: string) => {
        warnings++;
        assert.equal(options.modal, true);
        return confirm ? action : undefined;
      } },
    };
    const loader = Module as unknown as { _load: (...args: any[]) => any };
    const originalLoad = loader._load;
    let actions: ReturnType<typeof createFileActions>;
    try {
      loader._load = function (id: string, ...args: any[]) {
        return id === 'vscode' ? vscode : originalLoad.call(this, id, ...args);
      };
      actions = createFileActions(new GitService(dir), async () => { refreshes++; });
    } finally { loader._load = originalLoad; }
    const request = { type, hash: change, paths: ['selected.txt'] };
    const initial = type === 'cherryPick' ? 'old' : 'new';
    const result = type === 'cherryPick' ? 'new' : 'old';

    assert.equal(await actions.run(request), false);
    assert.equal(warnings, 1);
    assert.equal(refreshes, 0);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(git('show', ':selected.txt'), initial);
    assert.equal((await readFile(join(dir, 'selected.txt'), 'utf8')).trim(), initial);

    confirm = true;
    for (const path of ['', '../outside', '/absolute', 'folder\\file', 'a//b', 'bad\0path', 'missing.txt']) {
      await assert.rejects(actions.run({ ...request, paths: [path] }), /Invalid path|not part of this comparison/);
    }
    await assert.rejects(actions.run({ ...request, paths: ['selected.txt', 'selected.txt'] }), /Duplicate paths/);
    await writeFile(join(dir, 'other.txt'), 'staged\n');
    git('add', '--', 'other.txt');
    await assert.rejects(actions.run(request), /clean working tree and index/);
    assert.equal(git('show', ':other.txt'), 'staged');
    assert.equal(git('show', ':selected.txt'), initial);
    assert.equal((await readFile(join(dir, 'selected.txt'), 'utf8')).trim(), initial);
    assert.equal(warnings, 1);
    assert.equal(refreshes, 0);
    git('restore', '--staged', '--worktree', '--', 'other.txt');

    assert.equal(await actions.run(request), true);
    assert.equal(warnings, 2);
    assert.equal(refreshes, 1);
    assert.equal(git('show', ':selected.txt'), result);
    assert.equal((await readFile(join(dir, 'selected.txt'), 'utf8')).trim(), result);
    assert.equal(git('show', ':other.txt'), initial);
    assert.equal((await readFile(join(dir, 'other.txt'), 'utf8')).trim(), initial);
    assert.equal(git('status', '--porcelain'), 'M  selected.txt');
    assert.equal(git('rev-parse', 'HEAD'), type === 'cherryPick' ? base : change);
  });
}
