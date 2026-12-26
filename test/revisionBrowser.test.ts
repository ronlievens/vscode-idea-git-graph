import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { RevisionTree } from '../src/revisionTree';
import { revisionContent, revisionUri } from '../src/revisionUri';

test('revision browser reads immediate children only and restores literal paths', async context => {
  const root = await mkdtemp(join(tmpdir(), 'revision-test-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const dir = 'folder [a]';
  const file = dir + '/-test.ts';
  await mkdir(join(repo, dir, 'nested'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  await writeFile(join(repo, file), 'old');
  await chmod(join(repo, file), 0o755);
  for (let i = 0; i < 105; i++) await writeFile(join(repo, dir, 'nested', 'match' + i), '');
  git('add', '.');
  git('-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'revision');
  const hash = git('rev-parse', 'HEAD');
  const tree = new RevisionTree(repo, hash);
  assert.deepEqual((await tree.children()).map(item => item.path), [dir]);
  const entries = await tree.children(dir);
  assert.deepEqual(entries.map(item => [item.type, item.size]), [['blob', 3], ['tree', undefined]]);
  assert.equal(entries[0].path, file);
  const signal = new AbortController().signal;
  assert.deepEqual(await tree.search('', signal), []);
  assert.equal((await tree.search('MATCH', signal)).length, 100);
  await writeFile(join(repo, file), 'new');
  const uri = revisionUri({ from: Object } as any, repo, hash, file);
  assert.equal(uri.path, '/' + file);
  assert.equal(await revisionContent(uri, async () => repo), 'old');
  assert.equal(await readFile(join(repo, file), 'utf8'), 'new');
  await assert.rejects(revisionContent(uri, async () => undefined));
  await tree.restore([file]);
  assert.equal(await readFile(join(repo, file), 'utf8'), 'old');
  const exported = await tree.exportDirectory(dir, root);
  assert.equal(await readFile(join(exported, '-test.ts'), 'utf8'), 'old');
  if (process.platform !== 'win32') {
    await symlink(root, join(repo, 'outside'));
    await assert.rejects(tree.restore(['outside/file']), /symbolic link/);
  }
});

test('rejects unsafe restore, export and revision URI paths before accessing Git', async () => {
  const tree = new RevisionTree('.', 'a'.repeat(40));
  for (const path of ['../file', 'a/../file', '/absolute', 'x\\y', 'a\0b', '.git/config', 'C:/x', '']) {
    await assert.rejects(tree.restore([path]), /Invalid revision path/);
    await assert.rejects(tree.exportDirectory(path, '.'), /Invalid revision path/);
  }
  const query = JSON.stringify({ repository: '.', revision: tree.hash, path: '../file' });
  await assert.rejects(revisionContent({ query }, async () => '.'), /Invalid revision URI/);
});
