import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GitService } from '../src/gitService';
import { MultiRepoFilter } from '../src/multiRepoFilter';

async function fixture(t: TestContext, start: number) {
  const root = await mkdtemp(join(tmpdir(), 'igg-log-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  run('init', '-qb', 'main');
  run('config', 'user.name', 'Alice');
  run('config', 'user.email', 'alice@example.com');
  run('config', 'commit.gpgsign', 'false');
  for (const day of [start, start + 2, start + 4, start + 6]) {
    if (day === start + 6) run('switch', '-qc', 'feature');
    const date = '2025-01-0' + day + 'T12:00:00Z';
    await writeFile(join(root, day === start ? 'other' : 'target'), String(day));
    run('add', '.');
    execFileSync('git', ['commit', '-qm', 'change ' + day, '-m', 'body token'], {
      cwd: root, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
    });
  }
  return { git: new GitService(root), head: run('rev-parse', 'HEAD') };
}

test('filtered cursor pages merge in date order with independent branch and path scopes', async t => {
  const a = await fixture(t, 1), b = await fixture(t, 2);
  const errors: string[] = [];
  const log = new MultiRepoFilter([a.git, b.git], (_, __, error) => { if (error) errors.push(error); });
  t.after(() => log.dispose());
  const signal = new AbortController().signal;
  log.reset({ author: 'Alice', since: '2025-01-02', until: '2025-01-07', text: 'token',
    roots: [{ enabled: true, branch: 'refs/heads/main' }, { enabled: true, path: 'target' }] });
  const result = [];
  for (let i = 0; i < 8; i++) {
    const page = await log.page(1, i > 0, signal);
    result.push(...page.commits.map(row => [row.repo, row.subject]));
    if (!page.hasMore) break;
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(result, [[1, 'change 6'], [0, 'change 5'], [1, 'change 4'], [0, 'change 3']]);
  log.reset({ text: '^' + b.head.slice(0, 12) + '|body tok.n', regex: true, roots: [{ enabled: false }, { enabled: true }] });
  assert.deepEqual((await log.page(10, false, signal)).commits.map(row => row.repo), [1, 1, 1, 1]);
  log.reset({ text: '^' + a.head.slice(0, 12), regex: true });
  assert.deepEqual((await log.page(10, false, signal)).commits.map(row => row.hash), ['0:' + a.head]);
  log.reset({ text: b.head.slice(0, 10) });
  assert.deepEqual((await log.page(10, false, signal)).commits.map(row => row.hash), ['1:' + b.head]);
  for (const regex of [false, true]) {
    log.reset({ text: 'token', regex, roots: [
      { enabled: true, branch: 'refs/heads/main refs/heads/feature' }, { enabled: false }
    ] });
    assert.deepEqual((await log.page(10, false, signal)).commits.map(row => row.subject),
      ['change 7', 'change 5', 'change 3', 'change 1']);
  }
  log.reset({ author: 'Bob' });
  assert.equal((await log.page(5, false, signal)).commits.length, 0);
  assert.deepEqual(errors, []);
});

test('filter switches cancel a slow query, ignore late results and isolate failed roots', async t => {
  let release!: () => void;
  let old!: AbortSignal;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const services = ['slow', 'good', 'broken'].map(name => new GitService(name));
  const statuses: string[] = [];
  for (const git of services) {
    t.mock.method(git, 'refs', async () => []);
    t.mock.method(git, 'log', async ({ signal, text }: { signal: AbortSignal; text: string }) => {
      if (git.repository === 'broken') throw new Error('locked');
      if (git.repository === 'slow' && text === 'old') { old = signal; await delayed; }
      return [{ hash: text, parents: [], date: '', subject: text, author: 'Alice' }];
    });
  }
  const log = new MultiRepoFilter(services, (repo, state) => statuses.push(repo + state));
  t.after(() => log.dispose());
  const signal = new AbortController().signal;
  log.reset({ text: 'old' });
  let preview!: () => void;
  const shown = new Promise<void>(resolve => { preview = resolve; });
  const first = log.page(5, false, signal, commits => {
    assert.deepEqual(commits.map(c => c.hash), ['1:old']);
    preview();
  });
  await shown;
  log.reset({ text: 'new' });
  assert.equal(old.aborted, true);
  const current = await log.page(5, false, signal);
  const count = statuses.length;
  release();
  await assert.rejects(first, /abort/i);
  assert.equal(statuses.length, count);
  assert.deepEqual(current.commits.map(c => c.hash), ['0:new', '1:new']);
  assert.ok(statuses.includes('2error'));
});

test('slow and broken roots leave healthy results visible with bounded concurrency', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let active = 0, peak = 0;
  const services = Array.from({ length: 7 }, (_, index) => ({
    refs: async () => [],
    log: async () => {
      peak = Math.max(peak, ++active);
      try {
        if (!index) await gate;
        if (index === 2) throw new Error('locked');
        return [{ hash: String(index), parents: [], date: '', author: '', subject: '' }];
      } finally { active--; }
    }
  })) as unknown as GitService[];
  const statuses: string[] = [];
  const filter = new MultiRepoFilter(services, (repo, status) => { statuses[repo] = status; });
  let preview: number[] = [];
  const fallback = setTimeout(release, 3000);
  try {
    const result = await filter.page(10, false, new AbortController().signal, rows => {
      preview = rows.map(row => row.repo);
      release();
    });
    assert.deepEqual(preview, [1, 3, 4, 5, 6]);
    assert.deepEqual(result.commits.map(row => row.repo), [0, ...preview]);
    assert.equal(statuses[2], 'error');
    assert.ok(peak >= 2 && peak <= 4);
  } finally { clearTimeout(fallback); filter.dispose(); }
});
