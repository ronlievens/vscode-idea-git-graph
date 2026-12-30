import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../src/gitService';
import { createConflictPreview } from '../src/refActions';

test('merge preview reports paths without modifying staged or working files', async ctx => {
  const cwd = await mkdtemp(join(tmpdir(), 'preview-'));
  ctx.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd });
  git('init', '-q', '-b', 'main');
  const path = join(cwd, 'a b.txt');
  async function commit(value: string) {
    await writeFile(path, value);
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', value);
  }
  await commit('base');
  git('branch', 'base');
  await commit('ours');
  git('checkout', '-qb', 'other', 'base');
  await commit('theirs');
  await writeFile(path, 'staged');
  git('add', '.');
  await writeFile(path, 'dirty');
  const index = () => readFile(join(cwd, '.git/index'));
  const before = await index();
  const service = new GitService(cwd);
  const clean = await service.previewMergeConflicts('HEAD', 'base');
  if (!clean.supported) {
    assert.match(git('--version').toString(), /git version (1\.|2\.([0-9]|[12]\d|3[0-7])\.)/);
    return;
  }
  assert.deepEqual(clean, { supported: true, hasConflicts: false, conflictingFiles: [] });
  assert.deepEqual(await service.previewMergeConflicts('HEAD', 'main'),
    { supported: true, hasConflicts: true, conflictingFiles: ['a b.txt'] });
  assert.deepEqual(await index(), before);
  assert.equal(await readFile(path, 'utf8'), 'dirty');
  const controller = new AbortController();
  const pending = service.previewMergeConflicts('HEAD', 'main', controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('changing targets immediately aborts the previous preview and ignores late results', async () => {
  const signals: AbortSignal[] = [];
  const service = new GitService('.');
  service.previewMergeConflicts = async (_, target, signal) => {
    signals.push(signal!);
    return { supported: true, hasConflicts: true, conflictingFiles: [target] };
  };
  const preview = createConflictPreview();
  const first = preview.inspect(service, 'first');
  const next = preview.inspect(service, 'next');
  assert.equal(signals[0].aborted, true);
  assert.equal(await first, undefined);
  assert.match((await next)!, /next/);
});

test('older Git silently disables previews while revision errors propagate', async ctx => {
  const processes = require('../src/gitProcess') as typeof import('../src/gitProcess');
  const result = ctx.mock.method(processes, 'gitResult', async () => ({
    code: 129, stdout: Buffer.alloc(0), stderr: "error: unknown option 'write-tree'"
  }));
  const service = new GitService('.');
  assert.deepEqual(await service.previewMergeConflicts('HEAD', 'topic'),
    { supported: false, hasConflicts: false, conflictingFiles: [] });
  result.mock.mockImplementation(async () => ({
    code: 128, stdout: Buffer.alloc(0), stderr: 'invalid object'
  }));
  await assert.rejects(service.previewMergeConflicts('HEAD', 'missing'), processes.GitError);
});
