import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Memento } from 'vscode';
import { todoScanner, commitArguments, CommitDraft, defaults } from '../src/commitOptions';
import { GitService, parseSignature } from '../src/gitService';

test('SCM contributes Changes Plus without a built-in input toggle', () => {
  const { contributes } = require(join(process.cwd(), 'package.json'));
  assert.deepEqual(contributes.views.scm.map((v: any) => [v.id, v.name, v.type]), [
    ['ideaGitGraph.revision', 'Repository at Revision', undefined],
    ['ideaGitGraph.changesPlusView', 'Changes Plus', 'webview'],
    ['ideaGitGraph.reviewFiles', 'IDEA Git Review', undefined]
  ]);
  assert.ok(!contributes.commands.some((c: any) => c.command === 'ideaGitGraph.toggleCommitInput'));
});

test('shared options persist per repository, preserve drafts and reset amend after success', async () => {
  const values = new Map<string, unknown>();
  const store = { keys: () => [...values.keys()], get: (key: string) => values.get(key),
    update: async (key: string, value: unknown) => { values.set(key, value); } } as Memento;
  const draft = new CommitDraft(store, '/one');
  const load = async () => 'subject\n\nbody';
  await draft.change('amend', true, load);
  assert.equal(draft.message, 'subject\n\nbody');
  await draft.change('amend', false, load);
  draft.message = 'handwritten';
  await draft.change('amend', true, async () => assert.fail('Message already supplied'));
  await draft.change('signoff', true, load);
  await draft.change('after', 'remote', load);
  await draft.change('after', 'invalid', load);
  await draft.change('signoff', 'false', load);
  assert.equal(draft.message, 'handwritten');
  assert.deepEqual(new CommitDraft(store, '/one').options, { ...defaults, amend:true, signoff:true, after:'remote' });
  assert.deepEqual(new CommitDraft(store, '/two').options, defaults);
  await draft.committed();
  assert.equal(draft.message, '');
  assert.deepEqual(new CommitDraft(store, '/one').options, { ...defaults, signoff:true, after:'remote' });
});

test('commit CLI flags keep author as one argument and read the message from stdin', () => {
  assert.deepEqual(commitArguments(defaults), ['commit','-F','-']);
  assert.deepEqual(commitArguments({ ...defaults, author:' Pat Doe <p@example.com> ', amend:true, signoff:true,
    after:'remote', todo:true, format:true, organize:true }),
    ['commit','--amend','--author=Pat Doe <p@example.com>','--signoff','-F','-']);
});

test('TODO detection only counts added lines inside hunks, including lines beginning with ++', () => {
  const hits: string[] = [];
  const scan = todoScanner((_, __, line) => hits.push(line.slice(1).trim()));
  scan([
    'diff --git a/TODO b/TODO','--- a/TODO','+++ b/TODO','@@ -1,2 +1,4 @@ TODO',
    ' TODO unchanged','-FIXME removed','+// todo: new','+++FIXME','+TODOS',
    'diff --git a/FIXME b/FIXME','+++ b/FIXME','@@ -0,0 +1 @@','+FIXME later'
  ].join('\n') + '\n');
  assert.deepEqual(hits, ['// todo: new','++FIXME','FIXME later']);
});

test('literal staging paths, history, author, amend and upstream pushes use a real index', async ctx => {
  const root = await mkdtemp(join(tmpdir(), 'scm-commit-'));
  ctx.after(() => rm(root, {recursive:true, force:true}));
  const cwd = join(root, 'work'), bare = join(root, 'remote.git');
  execFileSync('git',['init','-qb','main',cwd]);
  const run = (...args: string[]) => execFileSync('git', args, {cwd,encoding:'utf8'}).trim();
  run('config','user.name','Test');
  run('config','user.email','test@example.com');
  run('config','commit.gpgsign','false');
  const git = new GitService(cwd);
  const name = 'file [a]';
  await writeFile(join(cwd, name), 'first');
  await writeFile(join(cwd, 'unrelated'), 'never staged');
  await git.stageChanges([name], true);
  await git.commitIndex('first\n\nbody', defaults);
  assert.deepEqual(await git.recentMessages(), ['first\n\nbody']);
  await writeFile(join(cwd, name),'TODO added\n');
  await git.stageChanges([name, 'unrelated'], false);
  assert.deepEqual(await git.stagedFiles(), [name]);
  const todos = await git.stagedTodos();
  assert.equal(todos.count, 1);
  assert.ok(todos.preview.includes('+TODO added'));
  await git.commitIndex('amended', { ...defaults, amend:true, signoff:true, author:'Pat Doe <p@example.com>' });
  assert.equal(run('rev-list','--count','HEAD'), '1');
  assert.equal(run('log','-1','--format=%an'), 'Pat Doe');
  assert.match(run('log','-1','--format=%B'), /Signed-off-by: Test/);
  assert.equal(run('status','--porcelain'), '?? unrelated');
  run('init','--bare','-q',bare);
  run('remote','add','origin',bare);
  assert.equal(await git.pushDestination(), undefined);
  assert.deepEqual(await git.pushDestination('origin'), {remote:'origin', ref:'refs/heads/main'});
  run('push','-qu','origin','HEAD:review');
  const destination = await git.pushDestination();
  assert.deepEqual(destination, {remote:'origin', ref:'refs/heads/review'});
  await git.stageChanges(['unrelated'], true);
  await git.commitIndex('second', defaults);
  await git.pushCommit(destination!);
  assert.ok((await git.refs()).find(ref => ref.name === 'refs/heads/main')?.hasUpstream);
  run('checkout','-qb','other');
  const selected = await git.pushDestination(undefined, 'main');
  assert.deepEqual(selected, destination);
  // Git's includes check consults the destination branch's local reflog.
  run('branch','review','HEAD');
  run('branch','-f','review','HEAD~1');
  await git.pushCommit(selected!, 'review');
  assert.equal(run('--git-dir',bare,'rev-parse','refs/heads/review'),run('rev-parse','review'));
  run('--git-dir',bare,'update-ref','refs/heads/review',run('rev-parse','HEAD'));
  await assert.rejects(git.pushCommit(selected!, 'review'), /stale info|rejected/i);
  assert.equal(run('--git-dir',bare,'rev-parse','refs/heads/review'),run('rev-parse','HEAD'));
});

test('parse all Git %G? codes and prefer fingerprints', () => {
  for (const status of 'GBUXYREN') {
    assert.deepEqual(parseSignature([status, 'Pat', 'fingerprint', 'key'].join('\0')),
      { status, signer: 'Pat', key: 'fingerprint' });
  }
  assert.equal(parseSignature('Z').status, '?');
  assert.equal(parseSignature('E\0\0\0key').key, 'key');
});
