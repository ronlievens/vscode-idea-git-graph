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
  await service.stage(['*.txt', '--help']);
  assert.deepEqual(await service.status(), [
    { index: 'A', workingTree: ' ', path: '*.txt' },
    { index: 'A', workingTree: ' ', path: '--help' },
    { index: '?', workingTree: '?', path: 'other.txt' },
  ]);
  await service.unstage(['*.txt', '--help']);
  assert.ok((await service.status()).every(entry => entry.index === '?' && entry.workingTree === '?'));
  for (const paths of [[], [''], ['other.txt', 'bad\0path']]) {
    await assert.rejects(service.stage(paths), /valid path/);
    await assert.rejects(service.unstage(paths), /valid path/);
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
  await service.stage(['old name.txt']);
  await service.commit('initial');
  await rename(join(dir, 'old name.txt'), join(dir, 'new name.txt'));
  await service.stage(['old name.txt', 'new name.txt']);
  await writeFile(join(dir, 'new name.txt'), 'modified after staging\n');
  assert.deepEqual(await service.status(), [{ index: 'R', workingTree: 'M', path: 'new name.txt', originalPath: 'old name.txt' }]);
  await service.unstage(['old name.txt', 'new name.txt']);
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
  await service.stage(['file.txt', 'other.txt']);
  await service.commit('old');
  const old = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'file.txt'), 'new\n');
  await service.stage(['file.txt']);
  await service.commit('new');
  await writeFile(join(dir, 'file.txt'), 'staged\n');
  await writeFile(join(dir, 'other.txt'), 'untouched\n');
  await service.stage(['file.txt']);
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
test('inline index edits preserve working content, reject stale input and quote patch-like lines', async t => {
  const root = await mkdtemp(join(tmpdir(), 'index-edit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const path = 'two words';
  const file = join(root, path);
  run('init', '-q');
  await writeFile(file, 'a\nb\nc');
  run('add', path);
  run('-c', 'user.name=T', '-c', 'user.email=t@example.org', 'commit', '-qm', 'base', '--no-gpg-sign');
  await writeFile(file, 'a\nchanged\nc');
  run('add', path);
  await writeFile(file, 'working');
  const service = new GitService(root);
  const signal = new AbortController().signal;
  const { readPatch } = await import('../src/hunks');
  const snapshot = () => readPatch(root, path, true, signal);
  const { raw } = await snapshot();
  await service.editStaged(path, raw, 0, 2, '+++ b/other\n@@', signal);
  assert.equal(run('show', ':' + path), 'a\n+++ b/other\n@@\nc');
  await assert.rejects(service.editStaged(path, raw, 0, undefined, 'stale', signal));
  assert.equal(run('show', ':' + path), 'a\n+++ b/other\n@@\nc');
  await service.editStaged(path, (await snapshot()).raw, 0, undefined, 'whole\n', signal);
  assert.equal(run('show', ':' + path), 'whole\n');
  assert.equal(await readFile(file, 'utf8'), 'working');
});
