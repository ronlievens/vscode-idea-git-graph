import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import type { OperationState } from '../src/gitOperation';

test('indicator hides when clean and offers only relevant merge actions', async () => {
  let state: OperationState | undefined;
  let visible = false;
  let changed!: () => void;
  let reads = 0;
  let watching = false;
  const subscriptions: { dispose(): void }[] = [];
  let click!: () => Promise<void>;
  let menu: string[] = [];
  const item = { dispose() {}, text: '', show() { visible = true; }, hide() { visible = false; } };
  const subscribe = () => ({ dispose() {} });
  const repo = { rootUri: { scheme: 'file', fsPath: '/repo' }, state: { onDidChange(fn: () => void) { changed = fn; return subscribe(); } } };
  const api = { repositories: [repo], onDidOpenRepository: subscribe, onDidCloseRepository: subscribe };
  const vscode = {
    StatusBarAlignment: { Left: 1 }, ThemeColor: class {}, RelativePattern: class {},
    window: {
      createStatusBarItem(alignment: number) { assert.equal(alignment, 1); return item; },
      onDidChangeActiveTextEditor: subscribe,
      showQuickPick(items: { label: string }[]) { menu = items.map(i => i.label); },
    },
    commands: { registerCommand(id: string, handler: typeof click) {
      assert.equal(id, 'ideaGitGraph.resolveGitOperation');
      click = handler;
      return subscribe();
    } },
    workspace: { isTrusted: true, createFileSystemWatcher: () => ({
      dispose() { watching = false; }, onDidCreate: subscribe, onDidChange: subscribe, onDidDelete: subscribe,
    }) },
  };
  const loader = Module as unknown as { _load: (...args: any[]) => any };
  const original = loader._load;
  try {
    loader._load = function (id, ...args) {
      if (id === 'vscode') return vscode;
      if (id === './gitApi') return { getGitApi: async () => api };
      if (id === './gitOperation') return { gitDirectory: async () => { watching = true; return '/repo/.git'; }, detectOperation: async () => { reads++; return state; } };
      return original.call(this, id, ...args);
    };
    require('../src/operationIndicator').registerOperationIndicator({ subscriptions }, () => undefined, () => undefined);
  } finally { loader._load = original; }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(visible, false);
  assert.equal(reads, 1);
  for (let i = 0; i < 20; i++) changed();
  assert.equal(reads, 1);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(reads, 2);
  state = { operation: 'merge', label: 'Merge in progress', conflicts: ['file'] };
  await click();
  assert.equal(visible, true);
  assert.equal(item.text, '$(error) Merge in progress');
  assert.deepEqual(menu, ['Open Conflicted Files', 'Open in 3-Way Merge Tool', 'Conflicts Dashboard', 'Continue Merge', 'Abort Merge']);
  state = { operation:'bisect', label:'Bisect in progress (~2 steps)', conflicts:[] };
  await click();
  assert.equal(item.text, '$(search) Bisect in progress (~2 steps)');
  assert.deepEqual(menu, ['Bisect: Mark Good', 'Bisect: Mark Bad', 'Bisect: Skip Commit', 'Bisect: Run Command...', 'Bisect: Reset (Stop)']);
  state = undefined;
  await click();
  assert.equal(visible, false);
  const before = reads;
  changed();
  assert.equal(watching, true);
  subscriptions.forEach(d => d.dispose());
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(watching, false);
  assert.equal(reads, before);
});
