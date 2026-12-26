import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { submoduleGraphHtml } from '../src/commitViewHtml';
import { GitService } from '../src/gitService';

test('gitlink diff exposes both endpoints and only commits in old..new', async t => {
  const root = await mkdtemp(join(tmpdir(), 'graph-module-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  const path = 'nested repo';
  git('init', '-q', path);
  const commit = (subject: string) => {
    git('-C', path, 'commit', '-q', '--allow-empty', '-m', subject);
    return git('-C', path, 'rev-parse', 'HEAD');
  };
  const link = (hash: string) => {
    git('update-index', '--add', '--cacheinfo', '160000', hash, path);
    git('commit', '-qm', 'pin');
  };
  const old = commit('start');
  link(old);
  const service = new GitService(root);
  assert.deepEqual((await service.diff('HEAD')).files[0].submodule, { next: old });
  const middle = commit('middle <script>');
  const next = commit('finish');
  link(next);
  const [file] = (await service.commitDetails('HEAD', { refs: false, patch: false })).diff.files;
  assert.deepEqual(file.submodule, { old, next });
  const log = await service.submoduleLog(file);
  assert.match(log, /finish[\s\S]*middle/);
  assert.doesNotMatch(log, /start/);
  const { hashes, html } = submoduleGraphHtml({} as import('vscode').Webview, path, old, next, log);
  assert.deepEqual([...hashes], [next, middle]);
  assert.match(html, /middle &lt;script&gt;/);
  await assert.rejects(service.submoduleLog({ ...file, path: '../outside' }));
});
