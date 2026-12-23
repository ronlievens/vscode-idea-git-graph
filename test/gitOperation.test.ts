import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../src/gitService';
import { conflictPaths, detectOperation, gitDirectory } from '../src/gitOperation';

test('operation markers and rebase progress take precedence over a clean index', async context => {
  const root = await mkdtemp(join(tmpdir(), 'git-operation-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const git = new GitService(root);
  const dir = await gitDirectory(git);
  const read = () => detectOperation(git, dir);
  assert.equal(await read(), undefined);
  for (const [file, operation] of [['CHERRY_PICK_HEAD', 'cherry-pick'], ['MERGE_HEAD', 'merge'], ['REVERT_HEAD', 'revert']]) {
    const marker = join(dir, file);
    await writeFile(marker, '1'.repeat(40) + '\n');
    assert.equal((await read())?.operation, operation);
    await rm(marker);
  }
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const folder = join(dir, name);
    await mkdir(folder);
    assert.equal((await read())?.label, 'Rebase in progress');
    await writeFile(join(folder, 'msgnum'), '2\n');
    await writeFile(join(folder, 'end'), '5\n');
    assert.equal((await read())?.label, 'Rebase in progress (2/5)');
    await rm(folder, { recursive: true });
  }
  await writeFile(join(root, 'ordinary'), 'edit');
  execFileSync('git', ['add', 'ordinary'], { cwd: root });
  assert.equal(await read(), undefined);
});

test('all seven unmerged codes are recognized without counting ordinary changes', () => {
  const codes = ['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD', ' M', 'A ', '??'];
  assert.deepEqual(conflictPaths(codes.map(path => ({ path, index: path[0], workingTree: path[1] }))), codes.slice(0, 7));
});

test('conflicts without markers disappear after staging', async context => {
  const root = await mkdtemp(join(tmpdir(), 'git-conflicts-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  run('init', '-q');
  const path = 'file with spaces';
  await writeFile(join(root, path), 'content');
  const hash = run('hash-object', '-w', path);
  execFileSync('git', ['update-index', '--index-info'], { cwd: root, input: '100644 ' + hash + ' 2\t' + path + '\n' });
  const git = new GitService(root);
  const dir = await gitDirectory(git);
  assert.deepEqual(await detectOperation(git, dir), { label: 'Conflicts (1)', conflicts: [path] });
  run('add', path);
  assert.equal(await detectOperation(git, dir), undefined);
});
