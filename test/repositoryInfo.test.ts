import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRemotes, parseSubmodules } from '../src/repositoryInfo';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GitService } from '../src/gitService';
import { createRefActions } from '../src/refActions';

test('remote URLs retain spaces, fetch and multiple push destinations', () => {
  assert.deepEqual(parseRemotes('origin\tlocal repo (fetch)\norigin\ta (push)\norigin\tb (push)\n'),
    [{ name: 'origin', fetch: ['local repo'], push: ['a','b'] }]);
});

test('submodule status handles uninitialized, changed, clean and conflicted paths', () => {
  const hash = 'a'.repeat(40);
  for (const status of ['-', '+', ' ', 'U']) {
    assert.deepEqual(parseSubmodules(status + hash + ' lib folder (heads/main)\n'),
      [{ status, hash, path: 'lib folder', description: 'heads/main' }]);
  }
  assert.deepEqual(parseSubmodules(''), []);
});

test('remote manager edits URL, renames and removes the selected remote', async ctx => {
  const cwd = await mkdtemp(join(tmpdir(), 'remote-manager-'));
  ctx.after(() => rm(cwd, { recursive:true, force:true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd }).toString().trim();
  run('init','-q');
  run('remote','add','origin','first');
  const choices = ['Edit URL', 'Rename', 'Remove remote'];
  const inputs = ['second path', 'newname'];
  const manager = createRefActions(new GitService(cwd), () => {}, {
    pick: async items => items.includes('Edit URL') ? choices.shift() : items[0],
    input: async () => inputs.shift(), confirm: async () => true,
    error: async message => assert.fail(message)
  });
  assert.equal(await manager.run('remoteManage'), true);
  assert.equal(run('remote','get-url','origin'), 'second path');
  assert.equal(await manager.run('remoteManage'), true);
  assert.equal(run('remote'), 'newname');
  assert.equal(await manager.run('remoteManage'), true);
  assert.equal(run('remote'), '');
});

test('three-dot comparison omits local-only commits and initialized submodules support sync and update', async ctx => {
  const root = await mkdtemp(join(tmpdir(), 'graph-module-'));
  ctx.after(() => rm(root, { recursive:true, force:true }));
  const cwd = join(root, 'parent');
  execFileSync('git',['init','-q',cwd]);
  const run = (...args: string[]) => execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.com',
    '-c','commit.gpgsign=false', ...args], { cwd, stdio:'pipe' }).toString().trim();
  const git = new GitService(cwd);
  run('commit','--allow-empty','-qm','base');
  run('checkout','-qb','topic');
  await writeFile(join(cwd, 'incoming'), 'change');
  run('add','.'); run('commit','-qm','topic');
  run('checkout','-qb','local','HEAD~');
  await writeFile(join(cwd, 'local-only'), 'local');
  run('add','.'); run('commit','-qm','local');
  const patch = await git.compareCurrent('refs/heads/topic');
  assert.match(patch, /incoming/);
  assert.doesNotMatch(patch, /local-only/);
  const path = 'lib folder';
  run('-c','protocol.file.allow=always','submodule','add','-q',cwd,path);
  assert.equal((await git.submodules())[0].path,path);
  await git.changeSubmodule(path, 'sync');
  await git.changeSubmodule(path, 'update');
});
