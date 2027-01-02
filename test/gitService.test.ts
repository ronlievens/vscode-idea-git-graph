import { GitCursor } from '../src/gitCursor';
import { diffLimit, truncatedDiff } from '../src/gitProcess';
import { isProtectedBranch } from '../src/validation';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, truncate, mkdtemp, rm, writeFile, rename, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitError, GitService } from '../src/gitService';

test('local branch deletion reports Git errors even when the native API is available', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-delete-branch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'initial');
  git('switch', '-qc', 'feature');
  git('commit', '--allow-empty', '-qm', 'unmerged');
  git('switch', '-q', '-');
  const repository = { rootUri: { scheme: 'file', fsPath: dir }, deleteBranch: async () => { throw new Error('Failed to execute git'); } };
  const Module = require('node:module');
  const original = Module._load;
  Module._load = function (id: string, ...args: unknown[]) {
    if (id === 'vscode') return { l10n: { t: (message: string, ...values: string[]) => message.replace(/\{(\d+)\}/g, (_match: string, index: string) => values[Number(index)]) }, Uri: { file: (path: string) => ({ fsPath: path }) }, extensions: { getExtension: () => ({ isActive: true, exports: { enabled: true, getAPI: () => ({ getRepository: () => repository }) } }) } };
    return original.call(this, id, ...args);
  };
  try {
    await assert.rejects(new GitService(dir).action('deleteBranch', 'feature'), /not fully merged/);
    assert.equal(git('branch', '--list', 'feature'), 'feature');
  } finally {
    Module._load = original;
  }
});

test('native Git API receives the stash message as an options object', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-stash-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'file'), 'initial');
  git('add', 'file');
  git('commit', '-qm', 'initial');
  await writeFile(join(dir, 'file'), 'changed');
  const repository = {
    rootUri: { scheme: 'file', fsPath: dir },
    createStash: async (options?: { message?: string }) => {
      git('stash', 'push', ...(options?.message ? ['-m', options.message] : []));
    },
  };
  const Module = require('node:module');
  const original = Module._load;
  Module._load = function (id: string, ...args: unknown[]) {
    if (id === 'vscode') return { Uri: { file: (path: string) => ({ fsPath: path }) }, extensions: { getExtension: () => ({ isActive: true, exports: { enabled: true, getAPI: () => ({ getRepository: () => repository }) } }) } };
    return original.call(this, id, ...args);
  };
  try {
    await new GitService(dir).action('stash', 'test');
    assert.match(git('stash', 'list'), /: On .*: test$/);
  } finally {
    Module._load = original;
  }
});

test('repository operations, pagination, filters, comparisons and actions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-service-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test Author');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  const service = new GitService(dir);
  assert.deepEqual(await service.log(), []);
  await writeFile(join(dir, 'a file.txt'), 'one\n');
  await service.stageChanges(['a file.txt'], true);
  assert.equal((await service.status())[0].index, 'A');
  await service.unstageChanges(['a file.txt']);
  assert.equal((await service.status())[0].index, '?');
  await service.stageChanges(['a file.txt'], true);
  git('commit', '-qm', 'first');
  const first = (await service.log())[0];
  assert.deepEqual(first.parents, []);
  const details = await service.commitDetails(first.hash);
  assert.deepEqual(details.signature, { status: '', signer: '', key: '' });
  assert.deepEqual(details.diff.files, [{ status: 'A', path: 'a file.txt' }]);
  assert.match(details.diff.patch, /\+one/);
  await writeFile(join(dir, 'a file.txt'), 'two\n');
  await service.stageChanges(['a file.txt'], true);
  await service.unstageChanges(['a file.txt']);
  assert.equal((await service.status())[0].workingTree, 'M');
  await service.stageChanges(['a file.txt'], true);
  git('commit', '-qm', 'second\n\nbody');
  const commits = await service.log();
  assert.deepEqual(commits.map(c => c.subject), ['second', 'first']);
  const hash = first.hash.slice(0, 12);
  assert.deepEqual((await service.log({ hash })).map(c => c.hash), [first.hash]);
  assert.deepEqual(await service.log({ hash, text: 'second', messageOnly: true }), []);
  assert.deepEqual(await service.log({ text: hash, messageOnly: true }), []);
  assert.equal((await service.log({ limit: 1, skip: 1 }))[0].hash, first.hash);
  assert.equal((await service.log({ author: 'nobody' })).length, 0);
  assert.equal((await service.log({ path: 'a file.txt' })).length, 2);
  assert.equal((await service.log({ path: 'missing' })).length, 0);
  assert.equal((await service.commitDetails('HEAD')).body.trim(), 'body');
  assert.deepEqual((await service.diff('HEAD', first.hash)).files, [{ status: 'M', path: 'a file.txt' }]);
  git('branch', 'feature');
  assert.ok((await service.refs()).some(ref => ref.name === 'refs/heads/feature'));
  git('switch', '-q', 'feature');
  assert.ok((await service.refs()).some(ref => ref.name === 'refs/heads/feature' && ref.head));
  await rename(join(dir, 'a file.txt'), join(dir, 'renamed file.txt'));
  await service.stageChanges(['a file.txt', 'renamed file.txt'], true);
  assert.equal((await service.status())[0].originalPath, 'a file.txt');
  git('commit', '-qm', 'rename');
  assert.equal((await service.diff('HEAD')).files[0].originalPath, 'a file.txt');
  await assert.rejects(service.diff('--help'), /Invalid revision/);
  await assert.rejects(service.stageChanges([], true), /valid path/);
  await assert.rejects(service.log({ limit: -1 }), /pagination/);
});

test('invalid repositories report Git errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'not-a-repository-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = new GitService(dir);
  await assert.rejects(service.log(), GitError);
  await assert.rejects(service.unstageChanges(['file']), GitError);
});

test('remote symbolic refs are not listed as branches', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-remote-symref-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'initial');
  const hash = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', hash);
  git('update-ref', 'refs/remotes/origin/feature/HEAD', hash);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const refs = await new GitService(dir).refs();
  assert.ok(!refs.some(ref => ref.name === 'refs/remotes/origin/HEAD'));
  assert.ok(refs.some(ref => ref.name === 'refs/remotes/origin/main'));
  assert.ok(refs.some(ref => ref.name === 'refs/remotes/origin/feature/HEAD'));
});

test('sidebar caches lightweight refs across services and notices nested, packed and HEAD changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-ref-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'one');
  git('branch', 'other');
  git('update-ref', 'refs/remotes/origin/team/a', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/team/a');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'tag.gpgSign=false', 'tag', '-a', 'v1', '-m', 'tag');
  let reads = 0;
  const load = () => {
    const service = new GitService(dir);
    const runner = service as unknown as { run(...args: unknown[]): Promise<string> };
    const run = runner.run.bind(service);
    Object.assign(service, { run(args: string[], ...rest: unknown[]) {
      if (args[0] === 'for-each-ref') {
        reads++;
        assert.ok(args.includes('--sort=-committerdate') && args.includes('--sort=-creatordate'));
        assert.doesNotMatch(args.join(' '), /%\(\*|upstream:track/);
      }
      return run(args, ...rest);
    } });
    return service.refs(undefined, refs => assert.ok(!refs.some(r => r.name.endsWith('/HEAD'))));
  };
  assert.equal((await load()).find(r => r.name === 'refs/tags/v1')?.hash, git('rev-parse', 'HEAD'));
  await load();
  assert.equal(reads, 1);
  git('update-ref', 'refs/remotes/origin/team/b', 'HEAD');
  assert.ok((await load()).some(r => r.name.endsWith('/team/b')));
  git('pack-refs', '--all');
  await load();
  git('symbolic-ref', 'HEAD', 'refs/heads/other');
  assert.equal((await load()).find(r => r.head)?.name, 'refs/heads/other');
  assert.equal(reads, 4);
});

test('reftable updates invalidate cached sidebar refs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-ref-table-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  try { git('init', '-q', '--ref-format=reftable'); }
  catch { return t.skip('Git lacks reftable support'); }
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'one');
  const load = () => new GitService(dir).refs(undefined, () => {});
  const refs = await load();
  assert.equal(await load(), refs);
  git('branch', 'new-topic');
  assert.ok((await load()).some(ref => ref.name === 'refs/heads/new-topic'));
});

test('sidebar and pickers order refs, worktrees and stashes newest first', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-ref-order-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgSign', 'false');
  const commit = (date: string) => execFileSync('git', ['commit', '--allow-empty', '-qm', date], { cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  commit('2020-01-01T12:00:00Z');
  git('branch', 'a-old');
  git('tag', 'a-old');
  git('update-ref', 'refs/remotes/origin/a-old', 'HEAD');
  git('worktree', 'add', '-q', 'a-old', 'a-old');
  commit('2022-01-01T12:00:00Z');
  git('branch', 'z-new');
  git('tag', 'middle');
  git('update-ref', 'refs/remotes/origin/z-new', 'HEAD');
  git('worktree', 'add', '-q', 'z-new', 'z-new');
  execFileSync('git', ['tag', '-a', 'z-new', '-m', 'recent tag', 'a-old^{commit}'],
    { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: '2024-01-01T12:00:00Z' } });
  for (const name of ['old', 'new']) {
    await writeFile(join(dir, 'file'), name);
    git('add', 'file');
    git('stash', 'push', '-qm', name);
  }
  const service = new GitService(dir);
  const refs = service.refs(undefined, items => {
    const names = (prefix: string) => items.map(r => r.name).filter(n => n.startsWith(prefix)).map(n => n.slice(prefix.length));
    assert.deepEqual(names('refs/heads/').filter(n => n !== 'main'), ['z-new', 'a-old']);
    assert.deepEqual(names('refs/remotes/origin/'), ['z-new', 'a-old']);
    assert.deepEqual(names('refs/tags/'), ['z-new', 'middle', 'a-old']);
  });
  const trees = await service.worktrees(undefined, refs);
  assert.deepEqual(trees.map(t => t.branch).filter(n => n !== 'main'), ['z-new', 'a-old']);
  assert.deepEqual(await service.refs(), await refs);
  assert.deepEqual(await service.stashes(), ['stash@{0}: On main: new', 'stash@{1}: On main: old']);
});

test('deep selection checks reject missing, amended-away and filtered commits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-deep-selection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (...args: string[]) => git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    'commit', '--allow-empty', '--no-gpg-sign', '-q', ...args);
  commit('-m', 'old');
  const checkHash = git('rev-parse', 'HEAD');
  const service = new GitService(dir);
  const scope = { checkHash, all: true };
  assert.equal((await service.log(scope))[0].hash, checkHash);
  assert.deepEqual(await service.log({ ...scope, text: 'absent' }), []);
  assert.deepEqual(await service.log({ ...scope, checkHash: 'f'.repeat(40) }), []);
  commit('--amend', '-m', 'replacement');
  assert.equal(await service.verifyCommit(checkHash), checkHash);
  assert.deepEqual(await service.log(scope), []);
  git('branch', 'other', checkHash);
  assert.deepEqual(await service.log({ checkHash, revision: 'main' }), []);
  assert.equal((await service.log(scope))[0].hash, checkHash);
});

test('tag refs resolve annotated and nested tags to their targets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-tag-target-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgSign', 'false');
  git('commit', '--allow-empty', '-qm', 'first');
  const first = git('rev-parse', 'HEAD');
  git('tag', 'light', first);
  git('tag', '-a', 'annotated', '-m', 'message', first);
  git('-c', 'advice.nestedTag=false', 'tag', '-a', 'nested', '-m', 'nested', 'annotated');
  git('commit', '--allow-empty', '-qm', 'second');
  const second = git('rev-parse', 'HEAD');
  git('tag', '-a', 'later', '-m', 'later', second);
  await writeFile(join(dir, 'blob'), 'data');
  const blob = git('hash-object', '-w', 'blob');
  git('tag', '-a', 'blob-tag', '-m', 'blob', blob);
  git('tag', '-a', 'v2.6.11', '-m', 'tree', 'HEAD^{tree}');
  git('tag', 'light-tree', 'HEAD^{tree}');
  git('-c', 'advice.nestedTag=false', 'tag', '-a', 'nested-tree', '-m', 'nested', 'v2.6.11');
  const service = new GitService(dir);
  const refs = await service.refs();
  assert.equal(await service.verifyCommit(first), first);
  await assert.rejects(service.verifyCommit('f'.repeat(40)), /does not exist/);
  await assert.rejects(service.verifyCommit(blob), /does not exist/);
  for (const name of ['v2.6.11', 'light-tree', 'nested-tree', 'blob-tag']) {
    const revision = 'refs/tags/' + name;
    assert.equal(refs.find(ref => ref.name === revision)?.nonCommitType, name === 'blob-tag' ? 'blob' : 'tree');
    assert.deepEqual(await service.log({ revision }), []);
  }
  assert.equal((await service.log({ all: true })).length, 2);
  assert.equal((await service.log({ revision: 'nested' }))[0].hash, first);
  await assert.rejects(service.revision('v2.6.11'), /tree object/);
  for (const name of ['light', 'annotated', 'nested']) {
    assert.equal(refs.find(ref => ref.name === `refs/tags/${name}`)?.hash, first);
    assert.equal((await service.commitDetails(first)).refs.find(ref => ref.name === `refs/tags/${name}`)?.hash, first);
  }
  assert.equal(refs.find(ref => ref.name === 'refs/tags/later')?.hash, second);
  assert.equal(refs.find(ref => ref.name === 'refs/tags/blob-tag')?.hash, blob);
  assert.equal((await service.commitDetails(second)).refs.some(ref => ref.name === 'refs/tags/annotated'), false);
  assert.equal((await service.commitDetails(first)).refs.some(ref => ref.name === 'refs/tags/later'), false);
});

test('search, file restoration, metadata and safely dispatched actions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-actions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test Author');
  git('config', 'user.email', 'test@example.com');
  git('config', 'tag.gpgSign', 'false');
  git('config', 'commit.gpgsign', 'false');
  const service = new GitService(dir);
  await writeFile(join(dir, 'a file.txt'), 'first\n');
  await service.stageChanges(['a file.txt'], true);
  git('commit', '-qm', 'needle first');
  const first = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'a file.txt'), 'second\n');
  await service.stageChanges(['a file.txt'], true);
  git('commit', '-qm', 'needle second');
  assert.equal((await service.log({ text: 'needle', limit: 1, skip: 1 }))[0].hash, first);
  assert.equal((await service.log({ text: first.slice(0, 10) }))[0].hash, first);
  assert.equal((await service.log({ text: 'NEEDLE' })).length, 2);
  assert.equal((await service.log({ text: 'NEEDLE', caseSensitive: true })).length, 0);
  assert.equal((await service.log({ text: 'needle (first|second)', regex: true })).length, 2);
  assert.equal((await service.log({ text: 'needle (first|second)' })).length, 0);
  await service.restoreFile(first, 'a file.txt');
  assert.equal(await readFile(join(dir, 'a file.txt'), 'utf8'), 'first\n');
  await assert.rejects(service.restoreFile(first, '../outside'), /Invalid path/);
  assert.equal((await service.commitDetails(first)).email, 'test@example.com');
  await service.action('createBranch', first, 'feature');
  await service.action('createTag', first, 'v1');
  assert.ok((await service.commitDetails(first)).refs.some(ref => ref.name === 'refs/tags/v1'));
  await service.action('checkout', 'feature');
  await writeFile(join(dir, 'a file.txt'), 'changed\n');
  await service.action('stash', 'test stash');
  assert.equal((await service.stashes()).length, 1);
  await service.action('stashPop', 'stash@{0}');
  assert.equal((await service.stashes()).length, 0);
  await service.action('reset', first, 'hard');
  await service.action('reset', first, 'soft');
  await service.action('createBranch', first, 'disposable');
  await service.action('deleteBranch', 'disposable');
  await service.action('deleteTag', 'v1');
  await assert.rejects(service.action('reset', 'HEAD', '--hard'), /Invalid/);
  await assert.rejects(service.action('checkout', '--help'), /Invalid/);
  await assert.rejects(service.action('createTag', 'HEAD', '--help'), /Invalid|failed/);
  await assert.rejects(service.action('stashDrop', '--all'), /Invalid/);
  await assert.rejects(service.action('unknown', 'HEAD'), /Invalid|Unsupported/);
});

test('detached HEAD and invalid HEAD are not treated as an empty repository', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-head-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  const service = new GitService(dir);
  assert.deepEqual(await service.log({ all: true }), []);
  git('commit', '--allow-empty', '-qm', 'first');
  const hash = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach');
  assert.equal((await service.log())[0].hash, hash);
  assert.ok((await service.refs()).every(ref => !ref.head));
  await writeFile(join(dir, 'staged'), 'data');
  await service.stageChanges(['staged'], true);
  await service.unstageChanges(['staged']);
  assert.equal((await service.status())[0].index, '?');
  const blob = git('hash-object', '-w', 'staged');
  git('update-ref', 'refs/tags/not-a-commit', blob);
  git('symbolic-ref', 'HEAD', 'refs/tags/not-a-commit');
  await assert.rejects(service.log(), GitError);
  await service.stageChanges(['staged'], true);
  await assert.rejects(service.unstageChanges(['staged']), GitError);
});

test('linked worktrees detect a shared split graph chain.info', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shared-graph-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'one');
  git('worktree', 'add', '--detach', 'linked');
  const graphs = join(dir, '.git/objects/info/commit-graphs');
  await mkdir(graphs, { recursive: true });
  await writeFile(join(graphs, 'commit-graph-chain.info'), 'chain');
  const service = new GitService(join(dir, 'linked'));
  const commands: string[][] = [];
  const run = service['run'].bind(service);
  Object.assign(service, { run: (args: string[]) => {
    commands.push(args);
    return run(args);
  } });
  assert.equal(await service.needsCommitGraph(), false);
  assert.ok(commands.some(args => args[0] === 'log'));
});

test('large pack indexes select date order without a graph or a count walk', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'large-order-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const index = join(dir, '.git/objects/pack/pack-test.idx');
  await writeFile(index, '');
  await truncate(index, 28 * 1000001);
  const service = new GitService(dir);
  const commands: string[][] = [];
  Object.assign(service, { run: async (args: string[]) => { commands.push(args); return ''; } });
  await service.log({ all: true });
  assert.equal(commands.length, 1);
  assert.ok(commands[0].includes('--date-order'));
  assert.ok(!commands[0].includes('--topo-order'));
});

test('small unfiltered history uses date order only with a monolithic or split commit graph', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-order-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'one');
  const service = new GitService(dir);
  const calls: boolean[] = [];
  Object.assign(service, { run: async (args: string[]) => { calls.push(args.includes('--date-order')); return ''; } });
  await service.log({ all: true });
  git('commit-graph', 'write', '--reachable');
  await service.log({ all: true });
  git('commit-graph', 'write', '--reachable', '--split=replace');
  await service.log({ all: true });
  assert.deepEqual(calls, [false, true, true]);
});

test('sparse searches bound both Git calls and resume past an empty window', async () => {
  const service = new GitService('.');
  const hashes = Array.from({ length: 4097 }, (_, i) => i.toString(16).padStart(40, '0'));
  let calls = 0;
  const cursor = new GitCursor();
  cursor.read = async (_root, args, format, offset, count) => {
    assert.equal(format, 'hash');
    assert.equal(count, 4097);
    assert.ok(!args.some(arg => arg.startsWith('--skip')));
    assert.equal(offset, calls * 4096);
    return hashes.slice(offset).map(hash => hash + '\n');
  };
  Object.assign(service, { run: async (args: string[], input: string) => {
    assert.ok(args.indexOf('--max-count=4096') < args.indexOf('--no-walk=unsorted'));
    assert.equal(input.trim().split('\n').length, calls++ ? 1 : 4096);
    return '';
  } });
  assert.deepEqual(await service.log({ cursor, all: true, text: 'abcd', onNextWindow: () => assert.fail() }), []);
  assert.equal(calls, 2);
});

test('hex search combines message and hash matches before pagination', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-hex-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'old');
  const first = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', `message\n\nbody ${first.slice(0, 8).toUpperCase()}`);
  const second = git('rev-parse', 'HEAD');
  const service = new GitService(dir);
  assert.deepEqual((await service.log({ text: first.slice(0, 8), limit: 1 })).map(c => c.hash), [second]);
  assert.deepEqual((await service.log({ text: first.slice(0, 8).toUpperCase(), limit: 1, skip: 1 })).map(c => c.hash), [first]);
  const cursor = new GitCursor();
  t.after(() => cursor.dispose());
  const options = { cursor, text: first.slice(0, 8), limit: 1 };
  assert.deepEqual((await service.log(options)).map(c => c.hash), [second]);
  assert.deepEqual((await service.log({ ...options, skip: 1 })).map(c => c.hash), [first]);
  assert.deepEqual(await service.log({ ...options, skip: 2 }), []);
});

test('action integrates history operations and reports conflicts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-action-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.editor', 'true');
  await writeFile(join(dir, 'file'), 'base\n');
  git('add', 'file');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  const service = new GitService(dir);
  await service.action('createBranch', base, 'feature');
  await service.action('checkout', 'feature');
  await writeFile(join(dir, 'feature'), 'feature\n');
  git('add', 'feature');
  git('commit', '-qm', 'feature');
  const feature = git('rev-parse', 'HEAD');
  await service.action('checkout', 'main');
  await service.action('merge', 'feature');
  assert.equal(git('rev-parse', 'HEAD'), feature);
  await service.action('revert', feature);
  assert.equal(git('show', '--format=%s', '--no-patch', 'HEAD'), 'Revert "feature"');
  await service.action('cherryPick', feature);
  assert.equal(await readFile(join(dir, 'feature'), 'utf8'), 'feature\n');
  await service.action('reset', base, 'mixed');
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.match(git('status', '--porcelain'), /\?\? feature/);
  await rm(join(dir, 'feature'));
  await service.action('checkout', 'feature');
  await writeFile(join(dir, 'other'), 'other\n');
  git('add', 'other');
  git('commit', '-qm', 'other');
  await service.action('checkout', 'main');
  await writeFile(join(dir, 'main'), 'main\n');
  git('add', 'main');
  git('commit', '-qm', 'main');
  const main = git('rev-parse', 'HEAD');
  await service.action('checkout', 'feature');
  await service.action('rebase', 'main');
  assert.equal(git('merge-base', 'HEAD', 'main'), main);
  assert.equal(git('log', '-1', '--format=%s'), 'other');
  await service.action('checkout', base);
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  await service.action('checkout', 'main');
  git('checkout', '-qb', 'conflict');
  await writeFile(join(dir, 'file'), 'conflict\n');
  git('commit', '-qam', 'conflict');
  await service.action('checkout', 'main');
  await writeFile(join(dir, 'file'), 'main change\n');
  git('commit', '-qam', 'main change');
  await assert.rejects(service.action('merge', 'conflict'), GitError);
  assert.match(git('status', '--porcelain'), /^UU file/m);
  git('merge', '--abort');
});

test('action stash variants preserve and remove the selected entries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-action-stash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'file'), 'base\n');
  git('add', 'file');
  git('commit', '-qm', 'base');
  const service = new GitService(dir);
  await writeFile(join(dir, 'file'), 'first\n');
  await service.action('stash', 'first');
  await writeFile(join(dir, 'file'), 'second\n');
  await service.action('stash', 'second');
  await service.action('stashApply', 'stash@{1}');
  assert.equal(await readFile(join(dir, 'file'), 'utf8'), 'first\n');
  assert.equal((await service.stashes()).length, 2);
  git('restore', 'file');
  await service.action('stashDrop', 'stash@{1}');
  assert.equal((await service.stashes()).length, 1);
  await service.action('stashPop', '');
  assert.equal(await readFile(join(dir, 'file'), 'utf8'), 'second\n');
  assert.equal((await service.stashes()).length, 0);
  await assert.rejects(service.action('stashPop', ''), GitError);
});

test('action fetch, push and pull use configured local remotes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-action-remote-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('init', '-q', '--bare', 'remote.git');
  git('remote', 'add', 'origin', join(dir, 'remote.git'));
  git('commit', '--allow-empty', '-qm', 'base');
  git('push', '-qu', 'origin', 'main');
  const service = new GitService(dir);
  git('commit', '--allow-empty', '-qm', 'pushed');
  await service.action('push', 'origin');
  assert.equal(git('--git-dir=remote.git', 'rev-parse', 'refs/heads/main'), git('rev-parse', 'HEAD'));
  git('reset', '--hard', 'HEAD^');
  await service.action('fetch', 'origin');
  await service.action('pull', 'origin');
  assert.equal(git('log', '-1', '--format=%s'), 'pushed');
  await service.action('fetch', '');
  await service.action('push', '');
  await service.action('pull', '');
  for (const action of ['fetch', 'push', 'pull']) {
    await assert.rejects(service.action(action, '--help'), /Invalid remote/);
    await assert.rejects(service.action(action, 'missing'), /Invalid remote/);
  }
});

test('action rejects invalid inputs and exposes Git failures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-action-errors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'base');
  const service = new GitService(dir);
  for (const action of ['merge', 'rebase', 'cherryPick', 'revert', 'reset']) {
    await assert.rejects(service.action(action, '--help', 'hard'), /Invalid revision/);
    await assert.rejects(service.action(action, 'missing-revision', 'hard'), GitError);
  }
  for (const action of ['stashApply', 'stashPop', 'stashDrop']) {
    await assert.rejects(service.action(action, 'stash@{-1}'), /Invalid stash/);
  }
  for (const action of ['createBranch', 'createTag']) {
    await assert.rejects(service.action(action, 'HEAD', '-bad'), /Invalid/);
    await assert.rejects(service.action(action, 'missing-revision', 'valid'), GitError);
  }
  for (const action of ['deleteBranch', 'deleteTag']) {
    await assert.rejects(service.action(action, '-bad'), /Invalid/);
    await assert.rejects(service.action(action, 'missing'), GitError);
  }
  await assert.rejects(service.action('checkout', 'missing-revision'), GitError);
  await assert.rejects(service.action('reset', 'HEAD'), /Invalid reset mode/);
  await assert.rejects(service.action('unknown', ''), /Unsupported action/);
  await assert.rejects(service.action('deleteBranch', 'main'), (error: unknown) => {
    assert.ok(error instanceof GitError);
    assert.equal(error.args[0], 'branch');
    assert.notEqual(error.code, 0);
    assert.ok(error.stderr);
    return true;
  });
});
test('reports a signed commit that Git cannot check as E, not N', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-signature-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', input }).trim();
  git(['init', '-q']);
  git(['config', 'gpg.program', join(dir, 'missing-gpg')]);
  const tree = git(['mktree'], '');
  const hash = git(['hash-object', '-t', 'commit', '-w', '--stdin'],
    `tree ${tree}\nauthor T <t@example.com> 0 +0000\ncommitter T <t@example.com> 0 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n fake\n -----END PGP SIGNATURE-----\n\nsigned\n`);
  git(['update-ref', 'HEAD', hash]);
  git(['config', 'log.showSignature', 'true']);
  const service = new GitService(dir);
  const calls: string[][] = [];
  const runner = service as unknown as { run(args: string[], input?: string, signal?: AbortSignal, consume?: (chunk: string) => boolean): Promise<string> };
  const run = runner.run.bind(service);
  runner.run = (args, input, signal, consume) => {
    calls.push(args);
    return run(args, input, signal, consume);
  };
  assert.equal((await service.log({ all: true }))[0].hash, hash);
  await service.refs();
  assert.equal((await service.commitDetails(hash)).signature.status, '');
  assert.ok(!calls.some(args => args[0] === 'rev-list' && args.includes('--parents')));
  assert.ok(calls.filter(args => args[0] === 'log').every(args => args.includes('--no-show-signature')));
  assert.equal(calls.filter(args => args[0] === 'for-each-ref').length, 1);
  assert.doesNotMatch(calls.flat().join(' '), /%G[?KS]|contents:signature|verify-tag/);
  assert.equal((await service.commitSignature(hash, new AbortController().signal))?.status, 'E');
  assert.equal(calls.filter(args => args.includes('-s') && args.join(' ').includes('%G?')).length, 1);
});

test('commit details include the committer separately from the author', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-committer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Ann', GIT_AUTHOR_EMAIL: 'ann@example.com', GIT_AUTHOR_DATE: '2026-01-02T10:00:00+01:00', GIT_COMMITTER_NAME: 'Bob', GIT_COMMITTER_EMAIL: 'bob@example.com', GIT_COMMITTER_DATE: '2026-01-03T10:00:00+01:00' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env }).trim();
  git('init', '-q');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const details = await new GitService(dir).commitDetails('HEAD');
  assert.deepEqual(details.committer, { name: 'Bob', email: 'bob@example.com', date: '2026-01-03T10:00:00+01:00' });
  assert.deepEqual(details.diff.files, []);
});

test('aborting a running log cancels the spawned Git process', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-log-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const controller = new AbortController();
  const page = new GitService(dir).log({ all: true, signal: controller.signal });
  controller.abort();
  await assert.rejects(page, { name: 'AbortError' });
});

test('force push adds includes protection unless Git predates 2.30', async () => {
  for (const version of ['2.29.4', '2.30.0', '3.0', 'unknown']) {
    const service = new GitService('.');
    const pushes: string[][] = [];
    Object.assign(service, { run: async (args: string[]) => {
      if (args[0] === '--version') return 'git version ' + version;
      if (args[0] === 'remote') return 'origin';
      if (args[0] === 'push') pushes.push(args);
      return 'main';
    } });
    const destination = { remote: 'origin', ref: 'refs/heads/main' };
    await service.pushCommit(destination, 'main');
    await service.pushCommit(destination);
    assert.deepEqual(pushes[0].slice(1, -3), version === '2.29.4' ? ['--force-with-lease'] : ['--force-with-lease', '--force-if-includes']);
    assert.equal(pushes[1][1], '--');
  }
});

test('protected branch globs match either end of a push', () => {
  const patterns = ['main', 'release/*', 'hotfix/**'];
  assert.ok(isProtectedBranch(patterns, 'main', 'other'));
  assert.ok(isProtectedBranch(patterns, 'other', 'release/1'));
  assert.ok(isProtectedBranch(patterns, 'hotfix/1/a', 'other'));
  assert.ok(!isProtectedBranch(patterns, 'release/1/a', 'mainline'));
});

test('literal bot authors and sparse matches cross 4096 commits without repeating a page', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-window-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const author = 'dependabot[bot]';
  const input = Array.from({ length: 4100 }, (_, i) =>
    `commit refs/heads/main\ncommitter ${i === 1 ? 'dependabotb' : author} <bot@example.com> ${1700000000 + i} +0000\ndata 4\n${String(i).padStart(4, '0')}\n\n`).join('');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input });
  const service = new GitService(dir);
  let next: number | undefined;
  const page = await service.log({ author, limit: 4097, onNextWindow: offset => { next = offset; } });
  assert.equal(page.length, 4096);
  assert.equal(next, 4096);
  const rest = await service.log({ author, scanOffset: next });
  assert.deepEqual(rest.map(c => c.subject), ['0003', '0002', '0000']);
  assert.equal(new Set([...page, ...rest].map(c => c.hash)).size, 4099);
  assert.deepEqual(await service.log({ author, text: '^0000$', regex: true }), rest.slice(-1));
  assert.deepEqual(await service.log({ text: rest[0].hash }), rest.slice(0, 1));
});

test('exact hash lookup respects the selected ref even when its messages mention the hash', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '--allow-empty', '--no-gpg-sign', '-qm', 'base');
  git('switch', '-qc', 'feature');
  git('commit', '--allow-empty', '--no-gpg-sign', '-qm', 'feature');
  const text = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  git('commit', '--allow-empty', '--no-gpg-sign', '-qm', 'See ' + text);
  const service = new GitService(dir);
  assert.deepEqual(await service.log({ text, revision: 'refs/heads/main' }), []);
  assert.deepEqual((await service.log({ text, revision: 'refs/heads/feature' })).map(c => c.hash), [text]);
});

test('file diff previews bound large output and mark truncation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  await writeFile(join(dir, 'large'), 'x'.repeat(diffLimit + 1024));
  git('add', 'large');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'large');
  const service = new GitService(dir);
  const selection = await service.fileHistory('large', 'HEAD', [1, 1]);
  assert.equal(selection.truncated, true);
  assert.equal(selection.hasMore, false);
  assert.equal(selection.commits.length, 1);
  const patch = await service.fileHistoryDiff('HEAD', 'large');
  assert.ok(patch.endsWith(truncatedDiff));
  assert.equal(Buffer.byteLength(patch), diffLimit + truncatedDiff.length);
});

test('graph details stream metadata and NUL-delimited first-parent changes in one unsigned read', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-details-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'old'), 'contents');
  git('add', 'old');
  git('commit', '-qm', 'initial');
  const root = git('rev-parse', 'HEAD');
  const path = process.platform === 'win32' ? 'new file' : 'new\nfile';
  git('switch', '-qc', 'rename-file');
  git('mv', 'old', path);
  git('commit', '-qm', 'rename');
  git('switch', '-qc', 'other-side', root);
  await writeFile(join(dir, 'other'), 'unrelated');
  git('add', 'other');
  git('commit', '-qm', 'other');
  git('merge', '--no-ff', '-qm', 'merge #123', '-m', 'body\nsecond line', 'rename-file');
  const merge = git('rev-parse', 'HEAD');
  const service = new GitService(dir);
  assert.deepEqual((await service.log({ firstParent: true })).map(c => c.hash), [merge, git('rev-parse', 'HEAD^'), root]);
  assert.deepEqual((await service.log({ noMerges: true, text: 'merge #123' })), []);
  assert.deepEqual((await service.log({ firstParent: true, noMerges: true, text: 'rename' })), []);
  const options = { refs: false, patch: false };
  assert.deepEqual((await service.commitDetails(root, options)).diff.files, [{ status: 'A', path: 'old' }]);
  const run = t.mock.method(service as any, 'run');
  const events: string[] = [];
  const detail = await service.commitDetails(merge, { ...options, onMetadata(data) {
    events.push(data.subject, data.body.trim());
    assert.equal(data.parents.length, 2);
  } });
  assert.deepEqual(events, ['merge #123', 'body\nsecond line']);
  assert.deepEqual(detail.diff.files, [{ status: 'R100', originalPath: 'old', path }]);
  assert.equal(run.mock.callCount(), 1);
  assert.doesNotMatch(run.mock.calls[0].arguments[0].join(' '), /%G[?KS]/);
  assert.equal((await service.commitDetails(merge, { ...options, compare: root })).diff.files.length, 2);
});

test('one live Git walk preserves both merge parents and disconnected tips across overlapping pages', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'graph-cursor-'));
  const cursor = new GitCursor();
  t.after(async () => { cursor.dispose(); await rm(dir, { recursive: true, force: true }); });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.org', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const commit = (name: string) => git('commit', '--allow-empty', '--no-gpg-sign', '-qm', name);
  commit('base');
  git('switch', '-qc', 'side');
  commit('side');
  git('switch', '-q', 'main');
  commit('main');
  git('merge', '--no-gpg-sign', '-qm', 'merge', 'side');
  git('switch', '-q', '--orphan', 'other');
  commit('other');
  const service = new GitService(dir);
  const expected = await service.log({ all: true });
  assert.equal(expected.find(c => c.subject === 'merge')?.parents.length, 2);
  for (let skip = 0; skip < expected.length; skip++)
    assert.deepEqual(await service.log({ cursor, all: true, skip, limit: 2 }), expected.slice(skip, skip + 2));
});

test('large merge details stop after one page and resume at complete NUL records', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'graph-files-'));
  const cursor = new GitCursor();
  t.after(async () => { cursor.dispose(); await rm(dir, { recursive: true, force: true }); });
  const git = (...args: string[]) => execFileSync('git', args, {cwd:dir, encoding:'utf8'}).trim();
  git('init','-q','-b','main');
  const files = Array.from({length: 2101}, (_,i) => 'M 100644 inline f' + String(i).padStart(4,'0') + '\ndata 1\nx\n').join('');
  const header = (name:string, n:number) => 'commit refs/heads/' + name + '\nmark :' + n + '\ncommitter Test <t@example.com> 170000000' + n + ' +0000\ndata 1\nx\n';
  const input = header('main',1) + '\n' + header('side',2) + 'from :1\n' + files + '\n' +
    header('main',3) + 'from :1\nmerge :2\n' + files + '\n';
  execFileSync('git',['fast-import','--quiet'],{cwd:dir,input});
  const gitService = new GitService(dir);
  const detail = await gitService.commitDetails('HEAD', {patch:false,refs:false,fileLimit:1000});
  const first = await gitService.commitDetails(detail.hash, {patch:false,refs:false,fileLimit:500,countFiles:true});
  assert.deepEqual(first.diff.truncation, { truncated: true, reason: 'maxEntries', limit: 500 });
  assert.equal(first.diff.files.length,500);
  assert.equal(first.diff.fileCount,2101);
  assert.ok(first.diff.more);
  assert.equal(detail.parents.length,2);
  assert.equal(detail.diff.files.length,1000);
  assert.ok(detail.diff.more);
  for (const offset of [1000,2000]) {
    const page = await gitService.diff(detail.hash,undefined,{patch:false,fileLimit:1000,page:{cursor,offset}});
    assert.equal(page.files[0].path,'f'+offset);
    assert.equal(page.files.length,offset === 1000 ? 1000 : 101);
    assert.equal(page.more,offset === 1000);
  }
});

test('graph branch filters distinguish authored history, HEAD and containing remote refs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'graph-branches-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Ada');
  git('config', 'user.email', 'ada@example.com');
  git('config', 'commit.gpgsign', 'false');
  const other = '--author=Other <other@example.com>';
  git('commit', other, '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'topic');
  git('commit', '--allow-empty', '-qm', 'mine');
  const mine = git('rev-parse', 'HEAD');
  git('commit', other, '--allow-empty', '-qm', 'tip');
  git('update-ref', 'refs/remotes/origin/topic', 'HEAD');
  git('switch', '-q', 'main');
  const service = new GitService(dir);
  const signal = new AbortController().signal;
  const expected = ['refs/heads/topic', 'refs/remotes/origin/topic'];
  const refs = await service.refs();
  assert.deepEqual((await service.myBranches(refs, signal)).sort(), expected);
  assert.deepEqual((await service.containingBranches(mine)).sort(), expected);
  assert.deepEqual(await service.reachableFromHead([base, mine], signal), [base]);
  const branchTips = refs.filter(ref => expected.includes(ref.name)).map(ref => ref.hash);
  assert.deepEqual((await service.log({ branchTips, limit: 10 })).map(row => row.subject), ['tip', 'mine', 'base']);
  assert.deepEqual(await service.log({ branchTips: [], limit: 10 }), []);
});

test('commit graph bounds size checks and measures HEAD lag across split writes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'graph-health-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'one');
  commit();
  const service = new GitService(dir);
  const run = service['run'].bind(service);
  let size = 50000;
  Object.assign(service, { run: (...args: Parameters<typeof run>) => args[0][0] === 'rev-list' ? String(size) : run(...args) });
  assert.equal(await service.needsCommitGraph(), false);
  size++;
  assert.equal(await service.needsCommitGraph(), true);
  git('commit-graph', 'write', '--reachable');
  assert.equal(await service.needsCommitGraph(), false);
  commit();
  assert.equal((await service.graphHealth()).behind, 1);
  assert.equal(await service.needsCommitGraph(), true);
  git('config', 'maintenance.commit-graph.enabled', 'true');
  assert.equal(await service.needsCommitGraph(), false);
  await assert.rejects(service.writeCommitGraph(AbortSignal.abort()), { name: 'AbortError' });
  await service.writeCommitGraph();
  assert.equal((await service.graphHealth()).behind, 0);
});

test('graph streams 100 matches before EOF, resumes on demand and terminates paused Git', { timeout: 5000 }, async t => {
  const processes = require('node:child_process') as typeof import('node:child_process');
  const spawn = processes.spawn;
  const cursor = new GitCursor();
  t.after(() => cursor.dispose());
  const children: import('node:child_process').ChildProcessWithoutNullStreams[] = [];
  t.mock.method(processes, 'spawn', (_file: string, args: string[]) => {
    assert.ok(args.includes('--grep=match'));
    const child = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)']);
    children.push(child);
    return child;
  });
  const controller = new AbortController();
  const options = { cursor, all: true, text: 'match', signal: controller.signal };
  const git = new GitService('.');
  const first = git.log(options);
  const [child] = children;
  const line = (i: number) => [String(i).padStart(40, '0'), '', 'Author', 'email', 'date', 'match ' + i].join('\0') + '\n';
  child.stdin.write(Array.from({ length: 100 }, (_, i) => line(i)).join(''));
  const rows = await first;
  assert.equal(rows.length, 100);
  assert.equal(rows[99].subject, 'match 99');
  const next = git.log({ ...options, skip: 100, limit: 1 });
  child.stdin.write(line(100));
  assert.equal((await next)[0].subject, 'match 100');
  assert.equal(children.length, 1);
  const closed = new Promise(resolve => child.once('close', () => resolve(child.signalCode)));
  controller.abort();
  assert.equal(await closed, 'SIGTERM');
});

test('replacing a graph filter cancels a blocked Git read', { timeout: 5000 }, async t => {
  const processes = require('node:child_process') as typeof import('node:child_process');
  const spawn = processes.spawn;
  const cursor = new GitCursor();
  t.after(() => cursor.dispose());
  const child = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)']);
  const closed = new Promise(resolve => child.once('close', () => resolve(child.signalCode)));
  t.mock.method(processes, 'spawn', () => child, { times: 1 });
  const dir = await mkdtemp(join(tmpdir(), 'graph-filter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const git = new GitService(dir);
  const pending = assert.rejects(git.log({ cursor, all: true, text: 'old' }), { name: 'AbortError' });
  assert.deepEqual(await git.log({ cursor, all: true, text: 'new' }), []);
  await pending;
  assert.equal(await closed, 'SIGTERM');
});

test('indexedRefs groups branches and tags sharing an object ID', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-indexed-refs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, {cwd:dir, encoding:'utf8'}).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '--allow-empty', '-m', 'initial');
  git('tag', '--no-sign', 'v1');
  const {byHash} = await new GitService(dir).indexedRefs();
  assert.deepEqual(byHash.get(git('rev-parse', 'HEAD'))?.map(ref => ref.name).sort(), ['refs/heads/main', 'refs/tags/v1']);
});

test('local refs arrive ahead of 10001 remote refs in bounded batches', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'graph-refs-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const git = (...args: string[]) => execFileSync('git', args, {cwd:dir, encoding:'utf8'}).trim();
  git('init','-qb','main');
  git('-c','user.name=T','-c','user.email=t@example.org','commit','--allow-empty','--no-gpg-sign','-qm','tip');
  const hash = git('rev-parse','HEAD');
  await writeFile(join(dir,'.git/packed-refs'), Array.from({length:10001}, (_,i) =>
    hash + ' refs/remotes/origin/b' + String(i).padStart(5,'0') + '\n').join(''));
  const start = performance.now();
  let batches = 0;
  const result = await new GitService(dir).indexedRefs(undefined, () => {}, batch => {
    if (!batches++) {
      assert.equal(batch[0].head, true);
      assert.ok(performance.now() - start <= 250);
    }
    assert.ok(batch.length <= 512);
  });
  assert.equal(result.byHash.get(hash)?.length, 10002);
});

test('deep jump starts at the requested object without a prefix scan', async () => {
  const service = new GitService('.');
  const hash = 'b'.repeat(40);
  const signal = new AbortController().signal;
  service.log = async options => {
    assert.deepEqual(options, {revision:hash, limit:100, signal});
    return [];
  };
  await service.jumpWindow(hash, signal);
});
