import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { autoRefresh } from '../src/autoRefresh';

const execFile = promisify(execFileCallback);

async function git(root: string, ...args: string[]) {
  return execFile('git', ['-C', root, ...args]);
}

async function repository() {
  const root = await mkdtemp(join(tmpdir(), 'idea-git-graph-refresh-'));
  await git(root, 'init', '-q');
  await git(root, 'config', 'user.name', 'Test');
  await git(root, 'config', 'user.email', 'test@example.invalid');
  await git(root, 'commit', '--allow-empty', '-m', 'initial');
  return root;
}

function vscode(api?: unknown) {
  return {
    window: { state: { focused: true } },
    workspace: {
      getConfiguration: () => ({ get: (_key: string, fallback: number) => fallback }),
      onDidChangeConfiguration: () => ({ dispose() {} })
    },
    extensions: { getExtension: (id: string) => id === 'vscode.git' && api ? { isActive: true, exports: api } : undefined }
  };
}

function event<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    subscribe(listener: (value: T) => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    fire(value: T) { for (const listener of listeners) listener(value); }
  };
}

function pause(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeout = 2000) {
  const until = Date.now() + timeout;
  while (!predicate() && Date.now() < until) await pause(20);
  assert.equal(predicate(), true, 'expected auto-refresh event before timeout');
}

const panel = { active: true, visible: true, webview: { postMessage: async () => true } };

test('VS Code Git API refreshes only when repository HEAD commit changes', async t => {
  const root = await repository();
  t.after(() => rm(root, { recursive: true, force: true }));
  const opened = event<any>();
  let commitChanged!: () => void;
  const repo = {
    rootUri: { fsPath: root },
    state: {
      HEAD: { commit: 'first' },
      onDidChange(listener: () => void) { commitChanged = listener; return { dispose() {} }; }
    }
  };
  const api = { repositories: [repo], onDidOpenRepository: opened.subscribe, onDidCloseRepository: () => ({ dispose() {} }) };
  const changes: AbortSignal[] = [];
  const polling = autoRefresh(vscode({ getAPI: () => api }) as any, panel as any, {} as any, [root],
    () => false, async () => {}, undefined, signal => { changes.push(signal); });
  t.after(() => polling.dispose());
  polling.configure();
  await pause(20);

  commitChanged();
  await pause(250);
  assert.equal(changes.length, 0);

  repo.state.HEAD = { commit: 'second' };
  commitChanged();
  await waitFor(() => changes.length === 1);
  repo.state.HEAD = { commit: 'second' };
  commitChanged();
  opened.fire(repo);
  await pause(250);
  assert.equal(changes.length, 1);

  let openedCommitChanged!: () => void;
  const openedRepo = {
    rootUri: { fsPath: root + '-opened' },
    state: {
      HEAD: { commit: 'opened-first' },
      onDidChange(listener: () => void) { openedCommitChanged = listener; return { dispose() {} }; }
    }
  };
  opened.fire(openedRepo);
  openedRepo.state.HEAD = { commit: 'opened-second' };
  openedCommitChanged();
  await waitFor(() => changes.length === 2);

  repo.state.HEAD = { commit: 'amended' };
  commitChanged();
  await waitFor(() => changes.length === 3);
});

test('disabled or unavailable vscode.git API does not prevent refresh setup', t => {
  assert.doesNotThrow(() => {
    const polling = autoRefresh(vscode() as any, panel as any, {} as any, [],
      () => false, async () => {});
    polling.configure();
    polling.dispose();
    const disabled = autoRefresh(vscode({ enabled: false }) as any, panel as any, {} as any, [],
      () => false, async () => {});
    disabled.configure();
    disabled.dispose();
  });
});

test('disposing auto-refresh closes event subscriptions and stops filesystem notifications', async t => {
  const root = await repository();
  t.after(() => rm(root, { recursive: true, force: true }));
  const opened = event<any>();
  let stateChanged!: () => void;
  let stateDisposals = 0, apiDisposals = 0;
  const repo = {
    rootUri: { fsPath: root },
    state: {
      HEAD: { commit: 'first' },
      onDidChange(listener: () => void) {
        stateChanged = listener;
        return { dispose() { stateDisposals++; } };
      }
    }
  };
  const api = {
    repositories: [repo],
    onDidOpenRepository: (listener: (openedRepo: any) => void) => {
      const subscription = opened.subscribe(listener);
      return { dispose() { apiDisposals++; subscription.dispose(); } };
    },
    onDidCloseRepository: () => ({ dispose() { apiDisposals++; } })
  };
  const changes: AbortSignal[] = [];
  const polling = autoRefresh(vscode({ getAPI: () => api }) as any, panel as any, {} as any, [root],
    () => false, async () => {}, undefined, signal => { changes.push(signal); });
  polling.configure();
  await pause(300);
  polling.dispose();

  repo.state.HEAD = { commit: 'after-dispose' };
  stateChanged();
  opened.fire(repo);
  await git(root, 'commit', '--allow-empty', '-m', 'after disposal');
  await pause(300);
  assert.equal(changes.length, 0);
  assert.equal(stateDisposals, 1);
  assert.equal(apiDisposals, 2);
});

test('CLI HEAD lock rename triggers a debounced refresh', async t => {
  const root = await repository();
  t.after(() => rm(root, { recursive: true, force: true }));
  const changes: AbortSignal[] = [];
  const polling = autoRefresh(vscode() as any, panel as any, {} as any, [root],
    () => false, async () => {}, undefined, signal => { changes.push(signal); });
  t.after(() => polling.dispose());
  polling.configure();
  await pause(250);

  const head = join(root, '.git', 'HEAD');
  const content = await readFile(head);
  await writeFile(head + '.lock', content);
  await rename(head + '.lock', head);
  await waitFor(() => changes.length === 1);
  await pause(250);
  assert.equal(changes.length, 1);
});

test('HEAD updates from multiple repositories trigger refreshes for both roots', async t => {
  const first = await repository();
  const second = await repository();
  t.after(async () => {
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  });
  const changes: AbortSignal[] = [];
  const polling = autoRefresh(vscode() as any, panel as any, {} as any, [first, second],
    () => false, async () => {}, undefined, signal => { changes.push(signal); });
  t.after(() => polling.dispose());
  polling.configure();
  await pause(300);

  for (const [index, root] of [first, second].entries()) {
    const head = join(root, '.git', 'HEAD');
    await writeFile(head + '.lock', await readFile(head));
    await rename(head + '.lock', head);
    await waitFor(() => changes.length === index + 1);
    await pause(250);
  }
  await pause(250);
  assert.equal(changes.length, 2);
});

test('CLI commit from a linked worktree refreshes the graph', async t => {
  const root = await repository();
  const worktree = root + '-worktree';
  t.after(async () => {
    await git(root, 'worktree', 'remove', '--force', worktree).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  await git(root, 'worktree', 'add', '-q', '-b', 'cli-worktree', worktree);

  const changes: AbortSignal[] = [];
  const polling = autoRefresh(vscode() as any, panel as any, {} as any, [worktree],
    () => false, async () => {}, undefined, signal => { changes.push(signal); });
  t.after(() => polling.dispose());
  polling.configure();
  await pause(300);
  await git(worktree, 'commit', '--allow-empty', '-m', 'worktree commit');

  await waitFor(() => changes.length === 1);
  await pause(250);
  assert.equal(changes.length, 1);
});

test('linked-worktree reflog bursts coalesce and abort the stale refresh', async t => {
  const root = await repository();
  const worktree = root + '-worktree';
  t.after(async () => {
    await git(root, 'worktree', 'remove', '--force', worktree).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  await git(root, 'worktree', 'add', '-q', '-b', 'linked', worktree);

  const signals: AbortSignal[] = [];
  const polling = autoRefresh(vscode() as any, panel as any, {} as any, [worktree],
    () => false, async () => {}, undefined, signal => {
      signals.push(signal);
      return new Promise<void>(() => {});
    });
  t.after(() => polling.dispose());
  polling.configure();
  await pause(300);

  const gitDir = (await git(worktree, 'rev-parse', '--absolute-git-dir')).stdout.trim();
  const worktreeLogs = join(gitDir, 'logs', 'HEAD');
  const entry = '\n' + 'a'.repeat(40) + ' ' + 'b'.repeat(40) + ' Test <test@example.invalid> 1 +0000\tcommit: burst\n';
  const resolvedLogs = await realpath(worktreeLogs);
  await writeFile(resolvedLogs, entry, { flag: 'a' });
  await pause(40);
  await writeFile(resolvedLogs, entry, { flag: 'a' });
  await waitFor(() => signals.length === 1);
  assert.equal(signals[0].aborted, false);

  await writeFile(resolvedLogs, entry, { flag: 'a' });
  await waitFor(() => signals.length === 2);
  assert.equal(signals[0].aborted, true);
});
