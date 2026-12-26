import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { historyStats } from '../src/historyStats';

test('statistics group by graph month, scope and author, cache by revision and honor cancellation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'graph-stats-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  run('init', '-q');
  run('config', 'user.email', 'test@example.org');
  await mkdir(join(root, 'dir'));
  const file = 'dir/a b';
  const commit = (author: string, month: string) => {
    run('add', '.');
    const date = '2024-' + month + '-15T12:00:00Z';
    execFileSync('git', ['-c', 'user.name=' + author, 'commit', '--no-gpg-sign', '-qm', author],
      { cwd: root, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
    return run('rev-parse', 'HEAD');
  };
  await writeFile(join(root, file), 'one\ntwo\n');
  await writeFile(join(root, 'dir/bin'), '\0binary');
  const first = commit('A|B', '01');
  await writeFile(join(root, file), 'two\n');
  await writeFile(join(root, 'dir/b'), 'three\n');
  await writeFile(join(root, 'c'), 'four\n');
  const head = commit('C', '02');
  const controller = new AbortController();
  const stats = (path: string, hash = head) => historyStats(root, hash, path, controller.signal);
  const result = await stats(file);
  assert.deepEqual(result.months, [
    { month: '2024-01', commits: 1, added: 2, deleted: 0, authors: [['A|B', 1]] },
    { month: '2024-02', commits: 1, added: 0, deleted: 1, authors: [['C', 1]] }
  ]);
  assert.equal((await stats('dir')).months[1].added, 1);
  assert.equal((await stats('')).months[1].added, 2);
  assert.equal((await stats(file, first)).months.length, 1);
  assert.equal(await stats(file), result);
  controller.abort();
  await assert.rejects(stats(file), { name: 'AbortError' });
});
