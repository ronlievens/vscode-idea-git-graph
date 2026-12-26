import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitService } from '../src/gitService';
import { createRefActions, RefActionDialogs } from '../src/refActions';

test('delete remote branch validates the selection, confirms and refreshes attempted pushes', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'ref-delete-remote-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), bare = join(dir, 'remote.git');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['init', '-q', '--bare', bare]);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(join(repo, 'file'), 'initial');
  git('add', 'file');
  git('commit', '-qm', 'initial');
  git('remote', 'add', 'origin', bare);
  git('push', '-q', 'origin', 'HEAD:refs/heads/feature/nested');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/feature/nested');
  let confirmed = false, refreshes = 0;
  const messages: string[] = [], errors: string[] = [];
  const dialogs: RefActionDialogs = {
    input: async () => undefined, pick: async () => undefined,
    confirm: async (message, detail) => { messages.push(message, detail); return confirmed; },
    error: async message => { errors.push(message); },
  };
  const workflow = createRefActions(new GitService(repo), () => { refreshes++; }, dialogs);
  assert.equal(await workflow.run('deleteRemoteBranch', 'origin/feature/nested'), false);
  assert.match(messages.join(' '), /origin/);
  assert.match(messages.join(' '), /feature\/nested/);
  assert.match(git('ls-remote', '--heads', 'origin'), /feature\/nested/);
  confirmed = true;
  for (const invalid of ['origin/HEAD', 'origin/missing', 'refs/heads/feature/nested', 'origin/-bad', 'origin/feature\0nested']) {
    assert.equal(await workflow.run('deleteRemoteBranch', invalid), false);
  }
  assert.equal(refreshes, 0);
  assert.equal(await workflow.run('deleteRemoteBranch', 'refs/remotes/origin/feature/nested'), true);
  assert.equal(git('ls-remote', '--heads', 'origin'), '');
  assert.equal(refreshes, 1);
  git('push', '-q', 'origin', 'HEAD:refs/heads/protected');
  execFileSync('git', ['--git-dir', bare, 'config', 'receive.denyDeletes', 'true']);
  assert.equal(await workflow.run('deleteRemoteBranch', 'origin/protected'), false);
  assert.match(git('ls-remote', '--heads', 'origin'), /protected/);
  assert.equal(refreshes, 2);
  assert.equal(errors.length, 6);
});

test('ref workflows use GitService and respect cancellation and confirmation', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'ref-actions-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgSign', 'false');
  await writeFile(join(dir, 'file'), 'initial');
  git('add', 'file');
  git('commit', '-qm', 'initial');
  const service = new GitService(dir);
  const inputs: (string | undefined)[] = [];
  let choice: string | undefined;
  let confirmed = false;
  let refreshes = 0;
  const errors: string[] = [];
  const confirmations: string[] = [];
  const dialogs: RefActionDialogs = {
    input: async () => inputs.shift(),
    pick: async items => choice === 'first' ? items[0] : choice,
    confirm: async message => { confirmations.push(message); return confirmed; },
    error: async message => { errors.push(message); },
  };
  const workflow = createRefActions(service, () => { refreshes++; }, dialogs);
  inputs.push(undefined);
  assert.equal(await workflow.run('stash'), false);
  await writeFile(join(dir, 'file'), 'changed');
  inputs.push('-m not an option');
  assert.equal(await workflow.run('stash'), true);
  assert.match((await service.stashes())[0], /-m not an option/);
  choice = 'first';
  assert.equal(await workflow.run('stashDrop'), false);
  assert.equal(confirmations.at(-1), 'Drop Stash 0?');
  assert.equal((await service.stashes()).length, 1);
  assert.equal(await workflow.run('stashApply'), true);
  confirmed = true;
  assert.equal(await workflow.run('stashDrop'), true);
  assert.equal((await service.stashes()).length, 0);
  assert.equal(await workflow.run('stashPop', '--all'), false);
  inputs.push('v1');
  assert.equal(await workflow.run('createTag', 'HEAD'), true);
  assert.equal(git('tag', '--list'), 'v1');
  assert.equal(await workflow.run('deleteTag'), true);
  assert.equal(git('tag', '--list'), '');
  inputs.push('--upload-pack=bad');
  assert.equal(await workflow.run('fetch'), false);
  inputs.push('--help');
  assert.equal(await workflow.run('createTag', 'HEAD'), false);
  assert.equal(refreshes, 7);
  assert.equal(errors.length, 3);
});

test('stash pop and drop explain their consequences and require confirmation', async () => {
  const calls: string[][] = [];
  const confirmations: string[][] = [];
  let confirmed = false, refreshes = 0;
  const service = {
    stashes: async () => ['stash@{2}: WIP on main: changes'],
    action: async (...args: string[]) => { calls.push(args); },
  } as unknown as GitService;
  const dialogs: RefActionDialogs = {
    input: async () => undefined,
    pick: async items => items[0],
    confirm: async (message, detail, button) => { confirmations.push([message, detail, button!]); return confirmed; },
    error: async message => { throw new Error(message); },
  };
  const workflow = createRefActions(service, () => { refreshes++; }, dialogs);
  for (const [action, detail, button] of [
    ['stashPop', 'Applies the stash to the working tree and removes it if successful. If applying fails, the stash is kept.', 'Pop Stash'],
    ['stashDrop', 'Permanently removes the stash without applying its changes.', 'Drop Stash'],
  ] as const) {
    confirmed = false;
    assert.equal(await workflow.run(action), false);
    assert.deepEqual(confirmations.at(-1), [action === 'stashPop' ? 'Pop Stash 2?' : 'Drop Stash 2?', detail, button]);
    assert.equal(calls.length, action === 'stashPop' ? 0 : 1);
    confirmed = true;
    assert.equal(await workflow.run(action, 'stash@{2}'), true);
    assert.deepEqual(calls.at(-1), [action, 'stash@{2}']);
  }
  assert.equal(refreshes, 2);
});

test('remote workflows dispatch defaults and explicit remote names', async () => {
  const calls: string[][] = [];
  const service = { action: async (...args: string[]) => { calls.push(args); } } as unknown as GitService;
  const inputs = ['', 'origin', undefined];
  const dialogs: RefActionDialogs = {
    input: async () => inputs.shift(),
    pick: async () => undefined,
    confirm: async () => false,
    error: async () => {},
  };
  let refreshes = 0;
  const workflow = createRefActions(service, () => { refreshes++; }, dialogs);
  assert.equal(await workflow.run('fetch'), true);
  assert.equal(await workflow.run('pull'), true);
  assert.equal(await workflow.run('push'), false);
  assert.equal(await workflow.run('push', 'upstream'), true);
  assert.deepEqual(calls, [['fetch', ''], ['pull', 'origin'], ['push', 'upstream']]);
  assert.equal(refreshes, 3);
});

test('extended workflows operate on real remotes, tags and stashes', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'ref-extended-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'), bare = join(dir, 'remote.git');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['init', '-q', '--bare', bare]);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgSign', 'false');
  await writeFile(join(repo, 'file'), 'initial');
  git('add', 'file');
  git('commit', '-qm', 'initial');
  const current = git('branch', '--show-current');
  const inputs: (string | undefined)[] = [];
  const picks: (string | undefined)[] = [];
  const errors: string[] = [];
  let confirmed = true, refreshes = 0;
  const dialogs: RefActionDialogs = {
    input: async () => inputs.shift(),
    pick: async () => picks.shift(),
    confirm: async () => confirmed,
    error: async message => { errors.push(message); },
  };
  const workflow = createRefActions(new GitService(repo), () => { refreshes++; }, dialogs);
  inputs.push(bare);
  assert.equal(await workflow.run('remoteAdd', 'origin'), true);
  inputs.push('published', current);
  assert.equal(await workflow.run('pushBranch', 'origin'), true);
  assert.equal(git('ls-remote', '--heads', 'origin', 'published').split('\t')[1], 'refs/heads/published');
  inputs.push('published');
  assert.equal(await workflow.run('pullBranch', 'origin'), true);
  git('tag', 'v1');
  picks.push('origin');
  assert.equal(await workflow.run('pushTag', 'v1'), true);
  assert.match(git('ls-remote', '--tags', 'origin'), /refs\/tags\/v1/);
  picks.push('origin');
  confirmed = false;
  assert.equal(await workflow.run('deleteRemoteTag', 'v1'), false);
  confirmed = true;
  picks.push('origin');
  assert.equal(await workflow.run('deleteRemoteTag', 'v1'), true);
  assert.equal(git('ls-remote', '--tags', 'origin'), '');
  picks.push('Fetch all and prune');
  assert.equal(await workflow.run('remoteManage'), true);
  await writeFile(join(repo, 'file'), 'changed');
  git('stash', 'push', '-qm', 'saved');
  inputs.push('from-stash');
  assert.equal(await workflow.run('stashBranch', 'stash@{0}'), true);
  assert.equal(git('branch', '--show-current'), 'from-stash');
  assert.equal(git('stash', 'list'), '');
  const before = refreshes;
  inputs.push('missing', current);
  assert.equal(await workflow.run('pushBranch', 'missing-remote'), false);
  assert.equal(refreshes, before);
  inputs.length = 0;
  inputs.push('missing-local-branch', 'missing-local-branch');
  assert.equal(await workflow.run('pushBranch', 'origin'), false);
  assert.equal(refreshes, before + 1);
  assert.equal(await workflow.run('remoteRemove', 'origin'), true);
  assert.equal(git('remote'), '');
  assert.equal(errors.length, 2);
});

test('stash and tag selections reject unavailable entries and respect cancellation', async () => {
  const calls: string[][] = [];
  const service = {
    stashes: async () => ['stash@{0}: saved', 'not a stash'],
    refs: async () => [{ name: 'refs/tags/v1' }, { name: 'refs/heads/main' }],
    action: async (...args: string[]) => { calls.push(args); },
  } as unknown as GitService;
  let selection: string | undefined;
  let confirmation = false;
  let refreshes = 0;
  const errors: string[] = [];
  const dialogs: RefActionDialogs = {
    input: async () => undefined,
    pick: async () => selection,
    confirm: async () => confirmation,
    error: async message => { errors.push(message); },
  };
  const workflow = createRefActions(service, () => { refreshes++; }, dialogs);
  assert.equal(await workflow.run('stashPop'), false);
  selection = 'invented';
  assert.equal(await workflow.run('stashApply'), false);
  assert.equal(await workflow.run('stashDrop', 'stash@{1}'), false);
  assert.equal(await workflow.run('deleteTag'), false);
  selection = 'stash@{0}: saved';
  assert.equal(await workflow.run('stashPop'), false);
  confirmation = true;
  assert.equal(await workflow.run('stashPop'), true);
  selection = 'v1';
  assert.equal(await workflow.run('deleteTag'), true);
  assert.deepEqual(calls, [['stashPop', 'stash@{0}'], ['deleteTag', 'v1']]);
  assert.equal(refreshes, 2);
  assert.equal(errors.length, 3);
});

test('mutation and refresh failures are reported and only attempted mutations refresh', async () => {
  let failMutation = true;
  let refreshes = 0;
  const errors: string[] = [];
  const service = { action: async () => { if (failMutation) throw new Error('mutation failed'); } } as unknown as GitService;
  const dialogs: RefActionDialogs = {
    input: async () => '', pick: async () => undefined, confirm: async () => true,
    error: async message => { errors.push(message); },
  };
  const workflow = createRefActions(service, () => { refreshes++; throw new Error('refresh failed'); }, dialogs);
  assert.equal(await workflow.run('fetch'), false);
  assert.equal(refreshes, 1);
  assert.match(errors[0], /mutation failed/);
  assert.match(errors[1], /refresh failed/);
  failMutation = false;
  assert.equal(await workflow.run('push', 'origin'), false);
  assert.equal(refreshes, 2);
  assert.match(errors[2], /refresh failed/);
});

test('remote and branch inputs are validated before mutations', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'ref-validation-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', dir]);
  const inputs: (string | undefined)[] = [];
  const picks: (string | undefined)[] = [];
  const errors: string[] = [];
  let refreshes = 0;
  const dialogs: RefActionDialogs = {
    input: async () => inputs.shift(), pick: async () => picks.shift(),
    confirm: async () => true, error: async message => { errors.push(message); },
  };
  const workflow = createRefActions(new GitService(dir), () => { refreshes++; }, dialogs);
  assert.equal(await workflow.run('remoteAdd', '-bad'), false);
  inputs.push('-bad-url');
  assert.equal(await workflow.run('remoteAdd', 'origin'), false);
  assert.equal(await workflow.run('remoteRemove', 'missing'), false);
  picks.push('unknown');
  assert.equal(await workflow.run('remoteManage'), false);
  inputs.push('bad..tag');
  assert.equal(await workflow.run('pushTag'), false);
  assert.equal(refreshes, 0);
  assert.equal(errors.length, 5);
  await t.test('remote editor masks private_token and client_secret and preserves the unchanged URL', async () => {
    const url = 'https://user:secret@example.com/repo?access_token=a&Token=b&signature=c&SIG=d&secret=e&password=f&api_key=g&apikey=h&private_token=i&client_secret=j&oauth_token=k&auth=l&ref=main';
    const masked = 'https://…@example.com/repo?access_token=…&Token=…&signature=…&SIG=…&secret=…&password=…&api_key=…&apikey=…&private_token=…&client_secret=…&oauth_token=…&auth=…&ref=main';
    execFileSync('git', ['remote', 'add', 'origin', url], { cwd: dir });
    picks.push('origin   ' + masked, 'Edit URL');
    let shown: string | undefined;
    dialogs.input = async options => shown = options.value;
    assert.equal(await workflow.run('remoteManage'), false);
    assert.equal(shown, masked);
    assert.equal(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: dir, encoding: 'utf8' }).trim(), url);
  });
});

test('empty stash and tag lists do not prompt or refresh; stash pop restores changes', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'ref-pop-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'file'), 'initial');
  git('add', 'file');
  git('commit', '-qm', 'initial');
  const errors: string[] = [];
  let picks = 0, refreshes = 0;
  const dialogs: RefActionDialogs = {
    input: async () => undefined,
    pick: async items => { picks++; return items[0]; },
    confirm: async () => true,
    error: async message => { errors.push(message); },
  };
  const workflow = createRefActions(new GitService(dir), () => { refreshes++; }, dialogs);
  assert.equal(await workflow.run('stashApply'), false);
  assert.equal(await workflow.run('deleteTag'), false);
  assert.equal(picks, 0);
  assert.equal(refreshes, 0);
  assert.equal(errors.length, 2);
  await writeFile(join(dir, 'file'), 'changed');
  git('stash', 'push', '-qm', 'saved');
  assert.equal(await workflow.run('stashPop'), true);
  assert.equal(git('stash', 'list'), '');
  assert.match(git('diff', '--', 'file'), /\+changed/);
  assert.equal(picks, 1);
  assert.equal(refreshes, 1);
});
test('clicked remote actions use the selected nested branch without picking a remote or branch', async t => {
  const dir = await mkdtemp(join(process.cwd(), 'ref-target-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bare = join(dir, 'remote.git'), cwd = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  execFileSync('git', ['init', '-qb', 'main', cwd]);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding:'utf8' }).trim();
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', 'unused');
  git('remote', 'add', 'upstream', bare);
  git('push', '-q', 'upstream', 'HEAD:refs/heads/team/topic', 'HEAD:refs/heads/other');
  git('commit', '--allow-empty', '-qm', 'next');
  const next = git('rev-parse', 'HEAD');
  let refreshes = 0;
  const unexpected = async (): Promise<never> => assert.fail('Unexpected prompt');
  const errors: string[] = [];
  const workflow = createRefActions(new GitService(cwd), () => { refreshes++; }, {
    pick: unexpected, input: unexpected, confirm: unexpected, error: async message => { errors.push(message); }
  });
  const selected = 'upstream/team/topic';
  assert.equal(await workflow.run('pushRemoteBranch', selected), true);
  assert.equal(git('--git-dir', bare, 'rev-parse', 'refs/heads/team/topic'), next);
  assert.equal(git('--git-dir', bare, 'rev-parse', 'refs/heads/other'), base);
  git('reset', '--soft', base);
  git('update-ref', 'refs/remotes/' + selected, base);
  assert.equal(await workflow.run('fetchRemoteBranch', 'refs/remotes/' + selected), true);
  assert.equal(git('rev-parse', selected), next);
  assert.equal(await workflow.run('pullRemoteBranch', selected), true);
  assert.equal(git('rev-parse', 'HEAD'), next);
  assert.deepEqual(errors, []);
  assert.equal(await workflow.run('pushRemoteBranch', 'upstream/missing'), false);
  assert.equal(refreshes, 3);
});
