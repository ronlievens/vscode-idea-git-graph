import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitService } from '../src/gitService';
import { compareBranches } from '../src/branchCompare';

test('compares divergent branch tips, renames, additions and deletions', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'branch-compare-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  run('init', '-q');
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.com');
  run('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'old name'), 'original\n');
  await writeFile(join(dir, 'removed'), 'removed\n');
  run('add', '.'); run('commit', '-qm', 'base');
  run('branch', 'left'); run('checkout', '-qb', 'right');
  run('mv', 'old name', 'new name'); run('rm', '-q', 'removed');
  await writeFile(join(dir, 'added'), 'added\n');
  run('add', '.'); run('commit', '-qm', 'right change');
  run('checkout', '-q', 'left');
  await writeFile(join(dir, 'left-only'), 'left\n');
  run('add', '.'); run('commit', '-qm', 'left change');
  const service = new GitService(dir);
  const refs = await service.refs();
  const left = refs.find(ref => ref.name === 'refs/heads/left')!;
  const right = refs.find(ref => ref.name === 'refs/heads/right')!;
  const result = await compareBranches(service, left, right);
  assert.deepEqual(result.left.map(commit => commit.subject), ['left change']);
  assert.deepEqual(result.right.map(commit => commit.subject), ['right change']);
  assert.equal(result.leftTruncated, false);
  assert.deepEqual(result.files, [
    { status: 'A', path: 'added' },
    { status: 'D', path: 'left-only' },
    { status: 'R100', originalPath: 'old name', path: 'new name' },
    { status: 'D', path: 'removed' },
  ]);
  const same = await compareBranches(service, left, left);
  assert.deepEqual([same.left, same.right, same.files], [[], [], []]);
  await assert.rejects(compareBranches(service, { ...left, hash: '--help' }, right));
});
