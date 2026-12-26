import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile, rename, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GitService } from '../src/gitService';
import { Changelists, localDirectory } from '../src/changelists';
import { Shelf } from '../src/shelf';
import { changeRows } from '../src/changesPlus';
import { defaults } from '../src/commitOptions';

async function repository(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'igg-shelf-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  run('init', '-q', '-b', 'main');
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.com');
  run('config', 'commit.gpgsign', 'false');
  const write = (path: string, value: string | Buffer) => writeFile(join(root, path), value);
  for (const path of ['one', 'two', 'three']) await write(path, path + '\n');
  run('add', '-A');
  run('commit', '-qm', 'base');
  const git = new GitService(root);
  const dir = await localDirectory(git);
  return { git, root, run, write, dir, shelf: await Shelf.open(git, dir), signal: new AbortController().signal };
}

test('changelists persist assignments, follow renames and clean up restored paths', async t => {
  const { dir, git, run, write, root } = await repository(t);
  const lists = await Changelists.load(dir);
  await write('one', 'first');
  await lists.reconcile(changeRows(await git.status()));
  const list = await lists.edit('Feature', 'Implement feature');
  await lists.activate(list.id);
  await write('new', 'added');
  run('mv', 'three', 'moved');
  await lists.reconcile(changeRows(await git.status()));
  assert.equal(lists.owner('one'), 'default');
  assert.equal(lists.owner('new'), list.id);
  await lists.move(['one', 'moved'], list.id);
  await lists.edit('Renamed', 'New draft', list.id);
  const restored = await Changelists.load(dir);
  assert.equal(restored.active, list.id);
  assert.equal(restored.owner('one'), list.id);
  assert.equal(restored.get(list.id).message, 'New draft');
  run('restore', 'one');
  await restored.reconcile(changeRows(await git.status()));
  assert.equal(restored.owner('one'), 'default');
  await restored.delete(list.id);
  assert.equal(restored.owner('new'), 'default');
  assert.equal(restored.active, 'default');
  assert.throws(() => restored.delete('default'));
  run('worktree', 'add', '-q', '-b', 'other', join(root, 'linked'));
  const other = await localDirectory(new GitService(join(root, 'linked')));
  assert.notEqual(other, dir);
  assert.equal((await Changelists.load(other)).lists.length, 1);
});

test('shelve modified, untracked binary and partially staged files, preview and restore selectively', async t => {
  const { dir, root, run, write, shelf, signal, git } = await repository(t);
  await write('one', 'index\n');
  run('add', 'one');
  await write('one', 'work\n');
  await write('two', 'unrelated');
  run('add', 'two');
  const binary = Buffer.from([0, 255, 10, 0, 9]);
  await write('new [1].bin', binary);
  const entry = await shelf.create('notes / test', ['one', 'new [1].bin'], signal);
  assert.equal(run('status', '--short'), 'M  two');
  assert.equal(entry.branchName, 'main');
  assert.equal(entry.baseCommitHash, run('rev-parse', 'HEAD'));
  assert.equal(entry.files[1].status, 'added');
  assert.deepEqual((await shelf.preview(entry, entry.files[1], signal)).after, binary);
  const preview = await shelf.preview(entry, entry.files[0], signal);
  assert.equal(preview.before.toString(), 'one\n');
  assert.equal(preview.after.toString(), 'work\n');
  await shelf.rename(entry.id, 'renamed');
  const reopened = await Shelf.open(git, dir);
  assert.equal((await reopened.list())[0].name, 'renamed');
  const lists = await Changelists.load(dir);
  const target = await lists.edit('Restored', '');
  await shelf.unshelve(entry.id, ['one'], true, signal, false, async paths => {
    assert.deepEqual(paths, ['one']);
    await lists.move(paths, target.id);
  });
  assert.equal((await Changelists.load(dir)).owner('one'), target.id);
  assert.equal(run('show', ':one'), 'index');
  assert.equal(await readFile(join(root, 'one'), 'utf8'), 'work\n');
  assert.equal(run('show', ':two'), 'unrelated');
  const [remaining] = await shelf.list();
  assert.equal(remaining.id, entry.id);
  assert.deepEqual(remaining.files.map(file => file.path), ['new [1].bin']);
  await shelf.unshelve(remaining.id, undefined, true, signal);
  assert.deepEqual(await readFile(join(root, 'new [1].bin')), binary);
  assert.deepEqual(await readdir(join(dir, 'shelf')), []);
});

test('shelved deletions and renames round trip and conflicting edits keep the archive', async t => {
  const { root, run, shelf, signal, write } = await repository(t);
  await rename(join(root, 'one'), join(root, 'renamed'));
  await rm(join(root, 'two'));
  run('add', '-A');
  const entry = await shelf.create('moves', ['renamed', 'two'], signal);
  assert.deepEqual(entry.files.map(file => file.status), ['renamed', 'deleted']);
  assert.equal(run('status', '--short'), '');
  await write('two', 'changed');
  await assert.rejects(shelf.unshelve(entry.id, undefined, true, signal));
  assert.equal((await shelf.list()).length, 1);
  assert.equal(await readFile(join(root, 'two'), 'utf8'), 'changed');
  run('restore', 'two');
  await shelf.unshelve(entry.id, undefined, true, signal);
  assert.equal(run('show', ':renamed'), 'one');
  assert.match(run('status', '--short'), /D  two/);
});

test('list commits include working files and selected index entries without unrelated staged changes', async t => {
  const { root, git, run, write } = await repository(t);
  await write('one', 'staged');
  await write('two', 'unrelated');
  run('add', 'one', 'two');
  await write('one', 'still working');
  await write('new', 'new');
  await git.commitSelection(['one', 'new'], 'feature', defaults, async index => {
    assert.deepEqual(await index.stagedFiles(), ['new', 'one']);
    return true;
  }, 'list');
  assert.equal(run('show', 'HEAD:one'), 'staged');
  assert.equal(await readFile(join(root, 'one'), 'utf8'), 'still working');
  assert.equal(run('show', 'HEAD:new'), 'new');
  assert.equal(run('show', 'HEAD:two'), 'two');
  assert.equal(run('show', ':two'), 'unrelated');
});

test('cancelled creation leaves files alone and three-way conflict retains both versions', async t => {
  const { root, run, git, write, shelf, signal } = await repository(t);
  await write('one', 'shelved\n');
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(shelf.create('cancelled', ['one'], stop.signal), { name: 'AbortError' });
  assert.equal(await readFile(join(root, 'one'), 'utf8'), 'shelved\n');
  assert.deepEqual(await shelf.list(), []);
  const entry = await shelf.create('conflict', ['one'], signal);
  await write('one', 'local\n');
  run('commit', '-qam', 'diverge');
  await assert.rejects(shelf.unshelve(entry.id, undefined, true, signal));
  await assert.rejects(shelf.unshelve(entry.id, undefined, false, signal, true));
  assert.deepEqual(await git.unmergedPaths(signal), ['one']);
  assert.equal(run('show', ':2:one'), 'local');
  assert.equal(run('show', ':3:one'), 'shelved');
  assert.equal((await shelf.list())[0].id, entry.id);
});

test('shelf handles unborn HEAD, names with spaces and empty files', async t => {
  const { root, run, write, shelf, signal } = await repository(t);
  run('switch', '--orphan', 'unborn');
  await write('empty file', '');
  await write('staged', 'content');
  run('add', 'staged');
  const entry = await shelf.create('unborn', ['empty file', 'staged'], signal);
  assert.equal(entry.baseCommitHash, '');
  assert.equal(run('status', '--short'), '');
  await shelf.unshelve(entry.id, undefined, false, signal);
  assert.equal(await readFile(join(root, 'empty file'), 'utf8'), '');
  assert.equal(run('show', ':staged'), 'content');
});

test('export includes index-only changes and file deletion retires only that patch', async t => {
  const { write, run, shelf, signal } = await repository(t);
  await write('one', 'index edit');
  run('add', 'one');
  await write('one', 'one\n');
  await write('two', 'work edit');
  const entry = await shelf.create('mixed', ['one', 'two'], signal);
  const patch = await shelf.exportPatch(entry);
  assert.match(patch.toString(), /index edit/);
  assert.match(patch.toString(), /work edit/);
  await shelf.remove(entry.id, ['two']);
  const retained = await shelf.get(entry.id);
  assert.doesNotMatch((await shelf.exportPatch(retained)).toString(), /work edit/);
  await shelf.unshelve(entry.id, undefined, true, signal);
  assert.equal(run('show', ':one'), 'index edit');
  assert.match(run('diff'), /\+one/);
});

test('shelf search isolates work and index patch matches by file', async t => {
  const { shelf, write, run, signal } = await repository(t);
  await write('one', 'index needle\n');
  run('add', 'one');
  await write('one', 'work needle\n');
  await write('two', 'other edit\n');
  const entry = await shelf.create('Feature', ['one', 'two'], signal);
  for (const query of ['INDEX needle', 'work needle'])
    assert.deepEqual(await shelf.search([entry], query, signal), [[entry.id, ['one']]]);
  assert.deepEqual(await shelf.search([entry], 'TWO', signal), [[entry.id, ['two']]]);
  assert.deepEqual(await shelf.search([entry], 'feat', signal), [[entry.id, ['one', 'two']]]);
  assert.deepEqual(await shelf.search([entry], 'missing', signal), []);
});

test('batch unshelve assigns only selected files and retires replaced patches', async t => {
  const { shelf, write, run, dir, signal } = await repository(t);
  for (const path of ['one', 'two', 'three']) await write(path, 'edited ' + path + '\n');
  run('add', 'two');
  const entry = await shelf.create('batch', ['one', 'two', 'three'], signal);
  const selected = ['one', 'two'];
  await shelf.unshelve(entry.id, selected, false, signal);
  assert.equal((await shelf.get(entry.id)).files.length, 3);
  assert.equal(run('diff', '--cached', '--name-only'), 'two');
  assert.equal(run('diff', '--name-only'), 'one');
  run('restore', '--staged', '--worktree', '--', ...selected);
  await shelf.unshelve(entry.id, selected, true, signal, false, async paths => {
    assert.deepEqual(paths.sort(), selected);
  });
  const retained = await shelf.get(entry.id);
  assert.deepEqual(retained.files.map(file => file.path), ['three']);
  assert.deepEqual((await readdir(join(dir, 'shelf'))).sort(), [entry.id + '.json', retained.patchId + '.patch'].sort());
  await shelf.unshelve(entry.id, ['three'], true, signal);
  assert.deepEqual(await readdir(join(dir, 'shelf')), []);
});
