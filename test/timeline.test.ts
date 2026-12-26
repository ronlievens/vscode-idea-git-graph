import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitService } from '../src/gitService';
import { Timeline, timelineFolder, commitType, timelineGroup } from '../src/timeline';

test('timeline metadata and graph share revision, message, path and pickaxe filters', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'timeline-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  run('init', '-q', '-b', 'main');
  run('config', 'user.name', 'Ada Test');
  run('config', 'user.email', 'ada@example.com');
  run('config', 'commit.gpgsign', 'false');
  for (const value of ['one', 'two', 'three']) {
    await writeFile(join(dir, 'a b'), value + '\n');
    run('add', '.');
    run('commit', '-qm', 'fix: ' + value);
  }
  const git = new GitService(dir);
  const scope = { revision: 'main', author: 'Ada Test', paths: ['a b'], text: 'fix: two', pickaxe: 'two' };
  const expected = run('rev-parse', 'HEAD~1');
  for (const timeline of [false, true]) {
    const rows = await git.log({ ...scope, timeline });
    assert.equal(rows[0].subject, 'fix: two');
    assert.deepEqual(rows.map(row => row.hash), [expected]);
  }
  assert.equal((await git.log({ all: true, timeline: true, limit: 1 })).length, 1);
  const chart = new Timeline();
  const refs = [{ hash: expected, name: 'refs/tags/v1', head: false }];
  let result: unknown;
  await chart.load(3, [{ git, scope, refs, repo: 1 }], message => { result = message; });
  assert.ok(chart.hashes.has('1:' + expected));
  assert.match(JSON.stringify(result), /"tags":\["v1"\]/);
  chart.cancel();
  assert.equal(chart.hashes.size, 0);
});

test('file lanes rank commits, cap hotspots and restrict paths within shared commits', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'timeline-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=a@example.com',
    '-c', 'commit.gpgsign=false', ...args], { cwd: dir });
  run('init', '-q');
  for (let i = 0; i < 55; i++) await writeFile(join(dir, 'cold' + i), 'a');
  for (const value of ['one', 'two']) {
    await writeFile(join(dir, 'z hot'), value);
    run('add', '.');
    run('commit', '-qm', value);
  }
  const git = new GitService(dir);
  const chart = new Timeline();
  async function lanes(paths?: string[], text?: string, group: 'file' | 'folder' = 'file') {
    let result: [string, number[]][] = [];
    await chart.load(1, [{ git, scope: { paths, text }, refs: [] }], message => {
      result = (message as { lanes: typeof result }).lanes;
    }, group);
    return result;
  }
  assert.deepEqual(await lanes(undefined, undefined, 'folder'), [['(root)', [0, 1]]]);
  const top = await lanes();
  assert.equal(top.length, 20);
  assert.deepEqual(top[0], ['z hot', [0, 1]]);
  assert.deepEqual(await lanes(['z hot'], 'one'), [['z hot', [0]]]);
  assert.equal((await lanes(Array.from({ length: 55 }, (_, i) => 'cold' + i))).length, 50);
});

test('switching groups aborts the pending file scan and suppresses its result', async () => {
  const git = new GitService('.');
  git.log = async () => [];
  let started!: () => void;
  const scanning = new Promise<void>(resolve => { started = resolve; });
  let scanSignal!: AbortSignal;
  git.timelineFiles = async (_, __, signal) => {
    scanSignal = signal;
    started();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()));
  };
  const chart = new Timeline();
  const messages: object[] = [];
  const send = (message: object) => messages.push(message);
  const sources = [{ git, scope: {}, refs: [] }];
  const pending = chart.load(1, sources, send, 'file');
  await scanning;
  await chart.load(2, sources, send, 'author');
  assert.ok(scanSignal.aborted);
  await pending;
  assert.equal(messages.length, 1);
  assert.deepEqual(messages.map(message => 'id' in message && message.id), [2]);
});

test('folder lanes drill down at directory boundaries', () => {
  assert.equal(timelineGroup('folder'), 'folder');
  assert.equal(timelineFolder('README.md'), '(root)');
  assert.equal(timelineFolder('src/search/a.ts'), 'src/');
  assert.equal(timelineFolder('src/search/a.ts', ['src']), 'src/search/');
  assert.equal(timelineFolder('src/search/a.ts', ['src/search/']), 'src/search/');
  assert.equal(timelineFolder('src2/search/a.ts', ['src']), 'src2/');
});

test('commit types recognize scoped and breaking conventional subjects', () => {
  assert.equal(timelineGroup('commitType'), 'commitType');
  assert.equal(commitType('FEAT(ui)!: change'), 'feat');
  assert.equal(commitType('fix!: change'), 'fix');
  assert.equal(commitType('docs: change'), 'docs');
  for (const subject of ['unknown: change', 'fix:no space', 'Revert feat: change', '']) {
    assert.equal(commitType(subject), 'other');
  }
});

test('switching repositories replaces selectable commits in every grouping', async () => {
  const git = new GitService('.');
  git.log = async () => [{ hash: 'abc', parents: [], author: 'Ada', email: '', date: '2024-01-01', subject: 'fix: bug' }];
  let scans = 0;
  git.timelineFiles = async (_, __, ___, visit) => {
    scans++;
    visit('abc', 'src/search/a.ts');
  };
  const chart = new Timeline();
  for (const group of ['branch', 'author', 'repository', 'file', 'folder', 'commitType'] as const) {
    for (const repo of [1, 2]) {
      let result: object = {};
      await chart.load(repo, [{ git, repo, scope: { paths: ['src'] }, refs: [] }], message => { result = message; }, group);
      assert.deepEqual([...chart.hashes], [repo + ':abc']);
      assert.match(JSON.stringify(result), /"commitType":"fix"/);
      if (group === 'folder') assert.deepEqual(Reflect.get(result, 'lanes'), [['src/search/', [0]]]);
    }
  }
  assert.equal(scans, 4);
});
