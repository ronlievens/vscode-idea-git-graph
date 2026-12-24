import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
