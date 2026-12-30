import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergePage } from '../src/multiRepo';

const row = (hash: string, day: number) => ({ hash, parents: ['base'], subject: hash, author: 'A', date: new Date(day * 86400000).toISOString() });

test('unified pages preserve repository identity, stable ties and unconsumed commits', () => {
  const page = mergePage([[row('same', 2), row('late', 4)], [row('same', 2), row('b', 3)]], 3);
  assert.deepEqual(page.commits.map(c => c.hash), ['0:late', '1:b', '0:same']);
  assert.deepEqual(page.commits[1].parents, ['1:base']);
  assert.equal(page.hasMore, true);
  const next = mergePage(page.remaining, 3);
  assert.deepEqual(next.commits.map(c => c.hash), ['1:same']);
  assert.equal(next.hasMore, false);
});

test('unified graph isolates failed log and ref reads and retries on refresh without shifting roots', async t => {
  const { GitService } = await import('../src/gitService');
  const { unifiedGraph } = await import('../src/multiRepo');
  const disposable = { dispose() {} };
  const warnings: string[] = [], states: any[] = [];
  let receive!: (raw: unknown) => Promise<void>;
  let dispose!: () => void;
  let broken = true;
  const repos = ['bad-log', 'ok', 'bad-refs', 'another', 'last'].map(name => ({
    rootUri: { fsPath: '/' + name }, state: { onDidChange: () => disposable }
  }));
  t.mock.method(GitService.prototype, 'log', async function (this: InstanceType<typeof GitService>) {
    if (broken && this.repository === '/bad-log') throw new Error('locked');
    return [row('same', 1)];
  });
  t.mock.method(GitService.prototype, 'refs', async function (this: InstanceType<typeof GitService>) {
    if (broken && this.repository === '/bad-refs') throw new Error('missing');
    return [{ name: 'refs/heads/main' }];
  });
  const vs = {
    commands: { registerCommand: () => disposable },
    workspace: { isTrusted: true, getConfiguration: () => ({ get: () => 15 }), onDidChangeConfiguration: () => disposable },
    window: { showWarningMessage: (message: string) => warnings.push(message) }
  };
  const panel = {
    onDidDispose: (fn: typeof dispose) => { dispose = fn; },
    webview: {
      onDidReceiveMessage: (fn: typeof receive) => { receive = fn; return disposable; },
      postMessage: (msg: any) => { if (msg.type === 'state') states.push(msg.state); }
    }
  };
  const loader = require('node:module');
  const original = loader._load;
  const mock = t.mock.method(loader, '_load', (id: string, ...args: unknown[]) =>
    id === 'vscode' ? vs : original.call(loader, id, ...args));
  unifiedGraph(panel as any, repos as any, { read: () => ({}), update: () => false } as any, async () => {});
  mock.mock.restore();
  t.after(() => dispose());
  await receive({ type: 'ready' });
  assert.deepEqual(states[0].commits.map((c: any) => c.hash), ['1:same', '3:same', '4:same']);
  assert.deepEqual(states[0].refs.roots.map((root: any) => root.refs.length), [0, 1, 0, 1, 1]);
  assert.equal(warnings.length, 2);
  await receive({ type: 'refresh' });
  assert.equal(warnings.length, 2);
  broken = false;
  await receive({ type: 'refresh' });
  assert.equal(states.at(-1).commits.length, 5);
});
