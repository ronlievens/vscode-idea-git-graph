import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localDirectory } from '../src/changelists';
import { registerConflictHandler } from '../src/gitProcess';
import { Shelf } from '../src/shelf';
import { GitService } from '../src/gitService';
import { checkoutRef, commitCheckoutTarget, sidebarRef } from '../src/refCheckout';

test('sidebar checkout uses named branches, explicit tracking and qualified tags', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'graph-checkout-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'base');
  git('branch', 'team/local');
  git('tag', '--no-sign', 'v1');
  git('branch', 'v1');
  git('remote', 'add', 'origin', '.');
  git('branch', 'origin/team/topic');
  git('update-ref', 'refs/remotes/origin/team/topic', 'HEAD');

  const service = new GitService(cwd);
  const commands: string[][] = [];
  const runner = service as unknown as { run(args: string[], input?: string): Promise<string> };
  const run = runner.run.bind(service);
  runner.run = (args, input) => {
    if (['checkout', 'switch'].includes(args[0])) commands.push(args);
    return run(args, input);
  };
  type Window = Parameters<typeof checkoutRef>[0];
  const window = {} as Window;
  await checkoutRef(window, service, sidebarRef('local', 'team/local'));
  assert.equal(git('branch', '--show-current'), 'team/local');
  const remote = sidebarRef('remote', 'origin/team/topic');
  await checkoutRef(window, service, remote);
  assert.equal(git('branch', '--show-current'), 'team/topic');
  assert.equal(git('rev-parse', '--symbolic-full-name', '@{upstream}'), remote);
  await checkoutRef(window, service, sidebarRef('tags', 'v1'));
  assert.equal(git('branch', '--show-current'), '');

  const choose = (index: number) => ({
    showQuickPick: async (items: unknown[]) => items[index],
    showInputBox: async ({ value }: { value: string }) => {
      assert.equal(value, 'team/topic');
      return 'alternate';
    }
  } as unknown as Window);
  await checkoutRef(choose(-1), service, remote);
  await checkoutRef(choose(0), service, remote);
  assert.equal(git('branch', '--show-current'), 'team/topic');
  await checkoutRef(choose(1), service, remote);
  assert.equal(git('branch', '--show-current'), 'alternate');
  assert.equal(git('rev-parse', '--symbolic-full-name', '@{upstream}'), remote);

  git('branch', '-d', 'v1');
  await assert.rejects(checkoutRef(window, service, sidebarRef('local', 'v1')));
  assert.deepEqual(commands, [
    ['checkout', 'team/local', '--'],
    ['checkout', '-b', 'team/topic', '--track', 'refs/remotes/origin/team/topic'],
    ['checkout', 'refs/tags/v1', '--'],
    ['checkout', 'team/topic', '--'],
    ['checkout', '-b', 'alternate', '--track', 'refs/remotes/origin/team/topic']
  ]);
  assert.ok(!commands.flat().some(arg => /^[a-f0-9]{7,40}$/i.test(arg)));
});

test('commit checkout resolves unique tips and offers locals, remotes, then detached HEAD', async () => {
  const hash = 'a'.repeat(40);
  const local = 'refs/heads/topic', remote = 'refs/remotes/origin/topic';
  const git = new GitService('.');
  const refs = [{ name: 'refs/tags/v1', hash, head: false }, { name: local, hash: 'b'.repeat(40), head: false }];
  git.refs = async () => refs;
  const resolve = (index?: number) => commitCheckoutTarget({
    showQuickPick: async (items: { target: string }[]) => {
      assert.ok(index !== undefined);
      return items[index];
    }
  } as unknown as typeof import('vscode').window, git, hash);
  assert.equal(await resolve(), hash);
  refs.push({ name: remote, hash, head: false });
  assert.equal(await resolve(), remote);
  refs.push({ name: local, hash, head: false });
  assert.equal(await resolve(0), local);
  assert.equal(await resolve(1), remote);
  assert.equal(await resolve(2), hash);
  assert.equal(await resolve(-1), undefined);
  refs.splice(2, 1);
  assert.equal(await resolve(), local);
});

test('Smart Checkout preserves staged, unstaged and untracked changes and leaves older stashes alone', async t => {
  const { writeFile, readFile } = await import('node:fs/promises');
  const cwd = await mkdtemp(join(tmpdir(), 'smart-checkout-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  const file = join(cwd, 'file');
  await writeFile(file, 'a\nb\nc\nd\ne\nf\ng\nh\n');
  git('add', '.');
  git('commit', '--no-gpg-sign', '-qm', 'base');
  git('switch', '-qc', 'topic');
  await writeFile(file, 'A\nb\nc\nd\ne\nf\ng\nh\n');
  git('commit', '--no-gpg-sign', '-qam', 'topic');
  git('switch', '-q', 'main');
  await writeFile(file, 'old');
  git('stash', 'push', '-qm', 'old');
  const old = git('rev-parse', 'refs/stash');
  await writeFile(file, 'a\nb\nc\nd\ne\nf\ng\nH\n');
  git('add', 'file');
  await writeFile(file, 'a\nb\nc\nd\ne\nf\ng\nHH\n');
  await writeFile(join(cwd, 'new'), 'untracked');
  const service = new GitService(cwd);
  await checkoutRef({ showWarningMessage: async () => undefined } as any, service, 'refs/heads/topic');
  assert.equal(git('branch', '--show-current'), 'main');
  await checkoutRef({ showWarningMessage: async () => 'Smart Checkout' } as any, service, 'refs/heads/topic');
  assert.equal(git('branch', '--show-current'), 'topic');
  assert.equal(git('rev-parse', 'refs/stash'), old);
  assert.deepEqual(await (await Shelf.open(service, await localDirectory(service))).list(), []);
  assert.match(git('show', ':file'), /^A[\s\S]*H$/);
  assert.match(await readFile(file, 'utf8'), /^A[\s\S]*HH\n$/);
  assert.equal(await readFile(join(cwd, 'new'), 'utf8'), 'untracked');
});

async function blockedCheckout(t: import('node:test').TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'restore-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const { writeFile } = await import('node:fs/promises');
  run('init', '-qb', 'main');
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.com');
  for (const value of ['base', 'topic']) {
    if (value === 'topic') run('switch', '-qc', value);
    await writeFile(join(cwd, 'file'), value + '\n');
    run('add', 'file');
    run('commit', '--no-gpg-sign', '-qm', value);
  }
  run('switch', '-q', 'main');
  await writeFile(join(cwd, 'file'), 'local\n');
  const git = new GitService(cwd);
  const shelf = await Shelf.open(git, await localDirectory(git));
  const checkout = (choice = 'Smart Checkout') => checkoutRef({ showWarningMessage: async () => choice } as any,
    git, 'refs/heads/topic');
  return { cwd, git, run, shelf, checkout };
}

test('Smart Checkout opens conflict resolution and retains the exact shelf', async t => {
  const { cwd, git, run, shelf, checkout } = await blockedCheckout(t);
  const opened: string[] = [];
  const handler = registerConflictHandler(async repo => { opened.push(repo); });
  t.after(() => handler.dispose());
  await assert.rejects(checkout(), /“Smart checkout before switching to topic” retained in Changes Plus → Shelf/);
  assert.deepEqual(opened, [cwd]);
  assert.deepEqual(await git.unmergedPaths(), ['file']);
  assert.equal(run('branch', '--show-current'), 'topic');
  const [entry] = await shelf.list();
  assert.equal(entry.name, 'Smart checkout before switching to topic');
  assert.ok(entry.timestamp > 0);
  assert.match((await shelf.patches(entry)).work.toString(), /\+local/);
});

test('failed Smart Checkout restores index, worktree and untracked files on the original branch', async t => {
  const { cwd, git, run, shelf, checkout } = await blockedCheckout(t);
  const { writeFile, readFile } = await import('node:fs/promises');
  run('add', 'file');
  await writeFile(join(cwd, 'file'), 'working');
  await writeFile(join(cwd, 'new'), 'untracked');
  const original = git.checkoutRef.bind(git);
  let attempts = 0;
  git.checkoutRef = async ref => {
    if (++attempts === 1) return original(ref);
    assert.equal(run('status', '--porcelain'), '');
    assert.equal((await shelf.list()).length, 1);
    throw new Error('checkout failed');
  };
  await assert.rejects(checkout(), /checkout failed/);
  assert.equal(run('branch', '--show-current'), 'main');
  assert.equal(run('show', ':file'), 'local');
  assert.equal(await readFile(join(cwd, 'file'), 'utf8'), 'working');
  assert.equal(await readFile(join(cwd, 'new'), 'utf8'), 'untracked');
  assert.deepEqual(await shelf.list(), []);
});

test('Force Checkout discards blocking edits without shelving', async t => {
  const { run, shelf, checkout } = await blockedCheckout(t);
  await checkout('Force Checkout');
  assert.equal(run('branch', '--show-current'), 'topic');
  assert.equal(run('status', '--porcelain'), '');
  assert.deepEqual(await shelf.list(), []);
});

test('detached switch offers Smart and Force Checkout and respects cancellation', async t => {
  const { run, git, shelf } = await blockedCheckout(t);
  const target = run('rev-parse', 'topic');
  const prompt = (choice?: string) => ({
    showWarningMessage: async (_message: string, options: { modal: boolean }, ...actions: string[]) => {
      assert.equal(options.modal, true);
      assert.deepEqual(actions, ['Smart Checkout', 'Force Checkout']);
      return choice;
    }
  }) as any;
  assert.equal(await checkoutRef(prompt(), git, target), false);
  assert.equal(run('branch', '--show-current'), 'main');
  assert.equal(await checkoutRef(prompt('Force Checkout'), git, target), true);
  assert.equal(run('branch', '--show-current'), '');
  assert.equal(run('rev-parse', 'HEAD'), target);
  assert.deepEqual(await shelf.list(), []);
});
