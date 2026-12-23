import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../src/gitService';
import { groupChanges, parseStatus } from '../src/localChanges';

test('porcelain v2 separates index and worktree changes and preserves NUL-delimited paths', () => {
  const groups = groupChanges(parseStatus([
    '1 .M N... 100644 100644 100644 a b  spaced  name',
    '1 A. N... 000000 100644 100644 0 b added',
    '1 .D N... 100644 100644 000000 a a deleted',
    '2 RM N... 100644 100644 100644 a b R100 new name', 'old\nname',
    '? dir/untracked\tfile',
    'u AA N... 000000 100644 100644 100644 0 a b both added', ''
  ].join('\0')));
  assert.deepEqual(groups.staged.map(f => [f.status, f.path, f.originalPath]), [['A', 'added', undefined], ['R', 'new name', 'old\nname']]);
  assert.deepEqual(groups.changes.map(f => [f.status, f.path]), [['M', ' spaced  name'], ['D', 'deleted'], ['M', 'new name']]);
  assert.equal(groups.changes[2].originalPath, undefined);
  assert.deepEqual(groups.untracked, [{ status: '?', path: 'dir/untracked\tfile' }]);
  assert.deepEqual(groups.conflicts, [{ status: 'U', path: 'both added' }]);
});

test('partial staging keeps distinct diff inputs and rollback restores only the worktree', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  const service = new GitService(dir);
  const path = join(dir, 'file');
  await writeFile(path, 'base');
  await service.stage(['file']);
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base');
  await writeFile(path, 'staged');
  await service.stage(['file']);
  await writeFile(path, 'local');
  const { staged, changes } = groupChanges(await service.status(true));
  assert.equal(await service.content('blob:' + staged[0].headBlob, 'file'), 'base');
  assert.equal(await service.content('blob:' + changes[0].indexBlob, 'file'), 'staged');
  await service.rollback(['file']);
  assert.equal(await readFile(path, 'utf8'), 'staged');
  await service.unstage(['file']);
  assert.equal(groupChanges(await service.status()).staged.length, 0);
  assert.equal(await readFile(path, 'utf8'), 'staged');
});
