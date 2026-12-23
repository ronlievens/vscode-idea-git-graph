import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConflictGit, describeConflict, sides } from '../src/conflictGit';

test('only rebase swaps stages and delete/modify labels follow normalized sides', () => {
  assert.deepEqual(sides(false), { yours: 2, theirs: 3 });
  assert.deepEqual(sides(true), { yours: 3, theirs: 2 });
  assert.equal(describeConflict(true, false, true), 'deleted in yours');
  assert.equal(describeConflict(true, true, false), 'deleted in theirs');
  assert.equal(describeConflict(false, true, true), 'added by both');
});

for (const kind of ['merge', 'rebase', 'cherry-pick', 'revert']) {
  test(kind + ' extracts real stages and supports resolution and exact undo', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'graph-merge-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
    const path = 'file [1] with space';
    const write = (value: string) => writeFile(join(dir, path), value + '\n');
    git('init', '-q', '-b', 'target');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    await write('base');
    await writeFile(join(dir, 'binary'), Buffer.from([0, 1]));
    await writeFile(join(dir, 'deleted'), 'old');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('branch', 'topic');
    await write('target');
    await writeFile(join(dir, 'binary'), Buffer.from([0, 2]));
    git('rm', 'deleted');
    git('commit', '-qam', 'target');
    git('switch', 'topic');
    if (kind === 'revert') git('reset', '--hard', 'target');
    await write('topic');
    await writeFile(join(dir, 'binary'), Buffer.from([0, 3]));
    await writeFile(join(dir, 'deleted'), 'new');
    git('add', '.');
    git('commit', '-qm', 'topic');
    assert.throws(() => git(kind, 'target'));
    const service = new ConflictGit(dir);
    const operation = await service.operation();
    assert.equal(operation.kind, kind);
    assert.equal(operation.yours, 'topic');
    assert.equal(operation.theirs, 'target');
    if (kind === 'rebase') assert.equal(operation.progress, 'commit 1 of 1');
    const files = await service.files(kind === 'rebase');
    const file = files.find(item => item.path === path)!;
    const content = await service.contents(file);
    assert.equal(content.yours, 'topic\n');
    assert.equal(content.theirs, kind === 'revert' ? 'base\n' : 'target\n');
    const original = await service.snapshot(path);
    const staged = await service.resolveFile(file, original, file.yours);
    assert.equal(git('show', ':' + path), 'topic');
    await write('external');
    await assert.rejects(service.check(path, staged), /changed/);
    await write('topic');
    await service.check(path, staged);
    await service.restore(path, original);
    assert.deepEqual(await service.snapshot(path), original);
    const binary = files.find(item => item.path === 'binary')!;
    assert.equal((await service.contents(binary)).binary, true);
    await service.resolveFile(binary, await service.snapshot('binary'), binary.yours);
    assert.deepEqual(await readFile(join(dir, 'binary')), Buffer.from([0, 3]));
    if (kind !== 'revert') {
      const deleted = files.find(item => item.path === 'deleted')!;
      assert.equal(deleted.badge, 'deleted in theirs');
      const snapshot = await service.snapshot('deleted');
      await service.resolveFile(deleted, snapshot, deleted.theirs);
      assert.equal(git('ls-files', '--stage', 'deleted'), '');
      await service.restore('deleted', snapshot);
      assert.deepEqual(await service.snapshot('deleted'), snapshot);
    }
    if (kind === 'merge' || kind === 'rebase') {
      for (const pending of await service.files(kind === 'rebase')) {
        const before = await service.snapshot(pending.path);
        await service.resolveFile(pending, before, 0, 'custom result\n');
      }
      await service.control(kind, 'continue');
      assert.equal(git('show', 'HEAD:' + path), 'custom result');
    } else if (kind === 'cherry-pick') await service.control(kind, 'skip');
    else await service.control(kind, 'abort');
    assert.equal((await service.operation()).kind, '');
  });
}
