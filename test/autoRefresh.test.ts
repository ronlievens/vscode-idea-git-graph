import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoRefresh } from '../src/autoRefresh';
import { changedNamespaces } from '../src/branchSidebar';
import { windowsExecutable } from '../src/keyImport';

test('polling checks refs only while active and serializes refreshes across interval changes', async t => {
  let interval: number | undefined, change!: (event: unknown) => void;
  let head = 'a', reads = 0, loads = 0, busy = false;
  let finish!: () => void;
  const messages: number[] = [];
  const state = { focused: true };
  const panel = { active: true, visible: true, webview: {
    postMessage: (message: any) => messages.push(message.autoRefreshInterval)
  } };
  const vs = { window: { state }, workspace: {
    getConfiguration: () => ({ get: (_: string, fallback: number) => interval ?? fallback }),
    onDidChangeConfiguration(fn: typeof change) { change = fn; return { dispose() {} }; }
  } };
  t.mock.timers.enable({ apis: ['setInterval'] });
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const polling = autoRefresh(vs as any, panel as any, {} as any, ['/repo'], () => busy, async () => {
    loads++;
    await new Promise<void>(resolve => { finish = resolve; });
  }, async () => { reads++; return head; });
  const set = (seconds: number) => {
    interval = seconds;
    change({ affectsConfiguration: () => true });
  };
  polling.configure();
  await tick(0);
  await tick(15000);
  assert.equal(reads, 2);
  assert.equal(loads, 0);
  head = 'b';
  panel.visible = false;
  await tick(15000);
  panel.visible = true;
  state.focused = false;
  await tick(15000);
  state.focused = true;
  busy = true;
  await tick(15000);
  assert.equal(reads, 2);
  busy = false;
  set(2);
  await tick(1999);
  assert.equal(loads, 0);
  await tick(1);
  await tick(2000);
  assert.equal(reads, 3);
  assert.equal(loads, 1);
  finish();
  await tick(0);
  set(0);
  await tick(30000);
  assert.equal(reads, 3);
  set(1);
  await tick(1000);
  assert.equal(loads, 1);
  polling.dispose();
  await tick(30000);
  assert.equal(reads, 4);
  assert.deepEqual(messages, [15, 2, 0, 1]);
});

test('loose ref changes narrow the query while packed changes invalidate all', () => {
  const paths = ['/git/packed-refs', '/git/refs/heads/topic'];
  assert.deepEqual(changedNamespaces(paths, '1,2', '1,3'), ['refs/heads/topic']);
  assert.equal(changedNamespaces(paths, '1,2', '2,2'), undefined);
});

test('Windows Git lookup skips relative and inaccessible candidates asynchronously', async () => {
  const seen: string[] = [];
  assert.equal(await windowsExecutable(['git', 'C:/bad', 'C:/good'], 'git', async path => {
    seen.push(String(path));
    if (path === 'C:/bad') throw Error();
  }), 'C:/good');
  assert.deepEqual(seen, ['C:/bad', 'C:/good']);
});
