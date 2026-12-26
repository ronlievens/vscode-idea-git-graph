import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitText } from '../src/gitProcess';
import { cleanMessage, nativeTemplate, templatePath, expandTemplate, authorMessages } from '../src/commitTemplates';

test('template paths resolve against the worktree or home', () => {
  const root = join(tmpdir(), 'repo');
  assert.equal(templatePath(root, '~/my template', tmpdir()), join(tmpdir(), 'my template'));
  assert.equal(templatePath(root, 'docs/msg'), join(root, 'docs/msg'));
  assert.equal(templatePath(root, join(tmpdir(), 'msg')), join(tmpdir(), 'msg'));
  assert.equal(expandTemplate('${branch} ${date}', 'feat/x', new Date(2026, 0, 9)), 'feat/x 2026-01-09');
});

test('Git template precedence, comment cleanup and author filtering', async ctx => {
  const root = await mkdtemp(join(tmpdir(), 'templates-'));
  ctx.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => gitText(root, args);
  await git('init', '-q');
  await writeFile(join(root, '.gitmessage'), 'fallback');
  assert.equal(await nativeTemplate(root), 'fallback');
  await writeFile(join(root, 'my template'), 'configured');
  await git('config', 'commit.template', 'my template');
  assert.equal(await nativeTemplate(root), 'configured');
  const message = '# help\nfix: #42\n\nbody\n#end\n';
  assert.equal(await cleanMessage(root, message), 'fix: #42\n\nbody');
  await git('config', 'commit.cleanup', 'verbatim');
  assert.equal(await cleanMessage(root, message), message);
  await git('config', 'user.name', 'Test');
  await git('config', 'user.email', 'a.b@example.org');
  await git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'mine');
  await git('commit', '--no-gpg-sign', '--allow-empty', '--author=Other <axb@example.org>', '-m', 'other');
  assert.deepEqual(await authorMessages(root, new AbortController().signal), ['mine']);
});
