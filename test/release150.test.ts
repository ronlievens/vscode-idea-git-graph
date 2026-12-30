import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Memento } from 'vscode';
import { BranchPins, localHistory, parseTracking } from '../src/branchSidebar';
import { GitService } from '../src/gitService';
import { filterPaths, parseGraphMessage } from '../src/graphMessages';

test('branch pins persist per root, distinguish remote names and hide deleted refs', async () => {
  const values = new Map<string, unknown>();
  const state = { keys: () => [...values.keys()], get: (key: string) => values.get(key),
    update: async (key: string, value: unknown) => { values.set(key, value); } } as Memento;
  const pins = new BranchPins(state, '/one');
  const local = 'refs/heads/origin/topic', remote = 'refs/remotes/origin/topic', renamed = 'refs/heads/new';
  const refs = [local, remote, renamed].map(name => ({ name }));
  await pins.update(local, local);
  await pins.update(remote, remote);
  await pins.rename(local, renamed);
  assert.deepEqual(new BranchPins(state, '/one').visible(refs), [remote, renamed]);
  assert.deepEqual(new BranchPins(state, '/two').visible(refs), []);
  await pins.update(remote);
  assert.deepEqual(pins.visible(refs.slice(0, 2)), []);
  assert.deepEqual(pins.visible(refs), [renamed]);
});

test('tracking distinguishes synchronized, missing and gone upstreams', () => {
  assert.deepEqual(parseTracking('a\0origin/a\0[ahead 23, behind 1]\nb\0origin/b\0[behind 4]\nc\0\0\nd\0origin/d\0[gone]\ne\0origin/e\0'), [
    { ref: 'a', upstream: 'origin/a', ahead: 23, behind: 1, gone: false },
    { ref: 'b', upstream: 'origin/b', ahead: 0, behind: 4, gone: false },
    { ref: 'c', upstream: null, ahead: 0, behind: 0, gone: false },
    { ref: 'd', upstream: 'origin/d', ahead: 0, behind: 0, gone: true },
    { ref: 'e', upstream: 'origin/e', ahead: 0, behind: 0, gone: false }
  ]);
});

test('rename, tracking and date-bounded multi-path history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'idea-graph-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  for (const [index, file] of ['first', 'two words', 'other', 'last', 'first'].entries()) {
    await writeFile(join(dir, file), String(index));
    git('add', '--', file);
    const date = '2025-01-0' + (index + 1) + 'T12:00:00Z';
    execFileSync('git', ['-c', 'user.name=Author ' + index, 'commit', '-qm', file], {
      cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date }
    });
  }
  git('branch', '--track', 'topic', 'main');
  git('switch', '-q', 'topic');
  git('-c', 'user.name=Author 1', 'commit', '--allow-empty', '-qm', 'ahead');
  const service = new GitService(dir);
  const { signal } = new AbortController();
  await assert.rejects(service.renameBranch('topic', 'topic', signal));
  await assert.rejects(service.renameBranch('topic', 'main', signal));
  await service.renameBranch('topic', 'new/topic', signal);
  assert.equal(git('branch', '--show-current'), 'new/topic');
  assert.deepEqual(await service.branchTracking(signal), [{ ref: 'refs/heads/new/topic', upstream: 'main', ahead: 1, behind: 0, gone: false }]);
  assert.deepEqual(await service.branchTracking(signal, ['refs/heads/new']), []);
  git('branch', '--track', 'feature/sub', 'main');
  assert.deepEqual(await service.branchTracking(signal, ['refs/heads/feature']), []);
  git('branch', '-D', 'feature/sub');
  const commits = await service.log({ all: true, paths: filterPaths('first, two words, last'),
    since: '2025-01-02T00:00:00Z', until: '2025-01-04T23:59:59Z' });
  assert.deepEqual(commits.map(commit => commit.subject), ['last', 'two words']);
  assert.equal(parseGraphMessage({ type: 'filter', filters: { path: 'first, ../outside' } }), undefined);
});

test('unpublished history resumes after a page, excludes remote ancestors and ignores cancelled reads', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'graph-local-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  const [base, parent, head] = ['base', 'parent', 'head'].map(subject => {
    git('-c', 'user.name=Test', '-c', 'user.email=t@example.org', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', subject);
    return git('rev-parse', 'HEAD');
  });
  git('update-ref', 'refs/remotes/origin/main', base);
  const local = localHistory(cwd, head);
  const { signal } = new AbortController();
  await assert.rejects(local.find([{ hash: head }], AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(local.known.size, 0);
  const [first, second] = await Promise.all([
    local.find([{ hash: head }], signal), local.find([{ hash: parent }, { hash: base }], signal)
  ]);
  assert.deepEqual(first, [head]);
  assert.deepEqual(second, [parent]);
  assert.equal(local.complete, true);
  assert.deepEqual([...local.known], [head, parent]);
  assert.deepEqual(await local.find([{ hash: head }, { hash: base }], signal), [head]);
});
