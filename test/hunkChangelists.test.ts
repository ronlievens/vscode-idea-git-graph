import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GitService } from '../src/gitService';
import { Changelists, localDirectory } from '../src/changelists';
import { Shelf } from '../src/shelf';
import { changeRows } from '../src/changesPlus';
import { readPatch } from '../src/hunks';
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


test('split hunks survive reload and shifts, unmatched lines require review', async t => {
  const { root, dir, write, signal } = await repository(t);
  const lists = await Changelists.load(dir);
  const { id } = await lists.edit('Fix', '');
  const inspect = async () => (await readPatch(root, 'one', false, signal)).hunks;
  await write('one', 'one\nfix\nother\n');
  await lists.inspect('one', await inspect(), { index: 0, lines: [1], owner: id });
  const restored = await Changelists.load(dir);
  assert.equal(restored.badges('one').length, 2);
  await write('one', 'above\none\nfix\nother\n');
  const moved = await restored.inspect('one', await inspect());
  assert.equal(moved.groups[0].find(mark => mark.line === 2)?.owner, id);
  await write('one', 'above\none\nedited\nother\n');
  await assert.rejects(restored.prepare(root, ['one'], id, signal), /needs review/);
  assert.match(restored.badges('one')[0].hunkBadge, /needs review/);
});

for (const staged of [false, true]) for (const action of ['commit', 'shelf']) {
  test(action + ' only assigned lines, staged=' + staged, async t => {
    const { git, root, run, write, dir, shelf, signal } = await repository(t);
    const lists = await Changelists.load(dir);
    const { id } = await lists.edit('Fix', '');
    await write('one', 'one\nfix\nother\n');
    await write('two', 'unrelated\n');
    run('add', 'two');
    if (staged) run('add', 'one');
    await lists.reconcile(changeRows(await git.status()));
    const { hunks } = await readPatch(root, 'one', staged, signal);
    await lists.inspect('one', hunks, { index: 0, lines: [1], owner: id });
    const files = await lists.prepare(root, ['one'], id, signal);
    if (action === 'commit') {
      await git.commitSelection(['one'], 'fix', defaults, async () => true, 'list', undefined, files);
      assert.equal(run('show', 'HEAD:one'), 'one\nfix');
      assert.equal(run('show', ':one'), staged ? 'one\nfix\nother' : 'one\nfix');
    } else {
      const entry = await shelf.create('fix', ['one'], signal, files);
      assert.equal(await readFile(join(root, 'one'), 'utf8'), 'one\nother\n');
      const preview = await shelf.preview(entry, entry.files[0], signal);
      assert.equal(preview.before.toString(), 'one\nother\n');
      assert.equal(preview.after.toString(), 'one\nfix\nother\n');
      await shelf.unshelve(entry.id, undefined, true, signal);
    }
    assert.equal(run('show', ':two'), 'unrelated');
    assert.equal(await readFile(join(root, 'one'), 'utf8'), 'one\nfix\nother\n');
  });
}

test('commit two shifted hunks while retaining the middle hunk in the working tree', async t => {
  const { git, root, run, write, dir, signal } = await repository(t);
  const base = Array.from({ length: 60 }, (_, i) => String(i) + '\n');
  await write('one', base.join(''));
  run('commit', '-qam', 'long file');
  const current = [...base];
  current[12] = 'first\n';
  current[28] = 'middle\n';
  current[49] = 'last\n';
  await write('one', current.join(''));
  const lists = await Changelists.load(dir);
  const { id } = await lists.edit('Feature', '');
  const { hunks } = await readPatch(root, 'one', false, signal);
  for (const index of [0, 2]) await lists.inspect('one', hunks, { index, owner: id });
  assert.equal(lists.badges('one').find(item => item.listId === id)?.hunkBadge, '2/3 hunks');
  await write('one', 'above\n' + current.join(''));
  const files = await lists.prepare(root, ['one'], id, signal);
  await git.commitSelection(['one'], 'selected', defaults, async () => true, 'list', undefined, files);
  await lists.consumed(files, id);
  assert.equal(await readFile(join(root, 'one'), 'utf8'), 'above\n' + current.join(''));
  current[28] = base[28];
  assert.equal(run('show', 'HEAD:one'), current.join('').trim());
  assert.equal(run('diff', '--cached'), '');
});

test('a repeated line cannot silently move to the remaining occurrence', async t => {
  const { dir } = await repository(t);
  const lists = await Changelists.load(dir);
  const { id } = await lists.edit('Feature', '');
  const hunk = { header: '', oldStart: 1, newStart: 1, lines: ['+same', ' context', '+same'] };
  await lists.inspect('one', [hunk], { index: 0, lines: [0], owner: id });
  const result = await lists.inspect('one', [{ ...hunk, lines: [' context', '+same'] }]);
  assert.equal(result.review, true);
  await lists.move(['one'], 'default');
  assert.equal(lists.hunks.entries.size, 0);
});

test('context ranges use the correct side for staged, unstaged and historical gaps', async t => {
  const { root, run, write, signal } = await repository(t);
  const { contextLines } = await import('../src/hunks');
  const hash = run('rev-parse', 'HEAD');
  const rows = Array.from({ length: 60 }, (_, i) => String(i));
  rows[22] = '';
  await write('one', rows.join('\n') + '\n');
  run('add', 'one');
  await write('one', rows.map((row, i) => i === 10 || i === 40 ? 'changed' : row).join('\n'));
  assert.deepEqual(await contextLines(root, 'one', '', signal, 15, 20), rows.slice(15, 35));
  assert.deepEqual(await contextLines(root, 'one', 'HEAD', signal, 0, 20), ['one']);
  assert.deepEqual(await contextLines(root, 'one', hash, signal, 0, 20), ['one']);
  await assert.rejects(contextLines(root, 'one', '--help', signal, 0, 20));
  await assert.rejects(contextLines(root, 'one', '', signal, 0, 21));
});

test('context streams past multi-megabyte lines and preserves an unterminated final line', async t => {
  const { root, run, write, signal } = await repository(t);
  const { contextLines } = await import('../src/hunks');
  await write('one', 'x'.repeat(3 * 1024 * 1024) + '\nnear EOF\nlast');
  run('add', 'one');
  assert.deepEqual(await contextLines(root, 'one', '', signal, 1, 20), ['near EOF', 'last']);
  await assert.rejects(contextLines(root, 'one', '', signal, 0, 20));
});

for (const action of ['commit', 'shelf']) test(action + ' mixed working region preserves staged edits', async t => {
  const { root, run, git, dir, signal, write, shelf } = await repository(t);
  const base = Array.from({length: 40}, (_, i) => i + '\n');
  await write('one', base.join(''));
  run('commit','-qam','base lines');
  base[1] = 'staged\n';
  await write('one', base.join(''));
  run('add','one');
  base[30] = 'working\n';
  await write('one', base.join(''));
  const lists = await Changelists.load(dir);
  const { id } = await lists.edit('Region', '');
  const index = await readPatch(root, 'one', true, signal);
  const work = await readPatch(root, 'one', false, signal);
  await lists.inspect('one', [...index.hunks, ...work.hunks], { index: 1, owner: id });
  const partial = await lists.prepare(root, ['one'], id, signal);
  if (action === 'commit') {
    await git.commitSelection(['one'], 'region', defaults, async () => true, 'list', undefined, partial);
    assert.match(run('show','HEAD:one'), /working/);
    assert.doesNotMatch(run('show','HEAD:one'), /staged/);
    assert.equal(run('diff'), '');
  } else {
    const entry = await shelf.create('region', ['one'], signal, partial);
    assert.equal(run('diff'), '');
    await shelf.unshelve(entry.id, undefined, true, signal);
    assert.match(run('diff'), /working/);
  }
  assert.match(run('diff','--cached'), /staged/);
  assert.doesNotMatch(run('diff','--cached'), /working/);
});

test('composed regions apply together across files', async t => {
  const { root, run, write, signal } = await repository(t);
  const { composePatch } = await import('../src/hunks');
  const items = [];
  for (const path of ['one', 'two']) {
    await write(path, path + ' changed\n');
    items.push({ path, index: 0, staged: false, raw: (await readPatch(root, path, false, signal)).raw });
  }
  execFileSync('git', ['apply', '--cached'], { cwd: root, input: composePatch(items) });
  assert.equal(run('diff'), '');
  assert.equal(run('diff', '--cached', '--name-only'), 'one\ntwo');
});
