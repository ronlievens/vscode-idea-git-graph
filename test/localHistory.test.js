const test = require('node:test');
const assert = require('node:assert/strict');
const { snapshots, registerLocalHistory, historyFiles, historyKey } = require('../out/src/localHistory');

test('local entries exclude Git revisions, foreign resources and invalid ids', () => {
  const index = { resource: 'file:///a', entries: [
    { hash: 'abcdef', date: '2024-01-01' }, { id: '../x', timestamp: 3 },
    { id: 'abcd.ts', timestamp: 1 }, { id: 'efgh.ts', timestamp: 2 },
  ] };
  assert.deepEqual(snapshots(index, 'file:///b'), []);
  assert.deepEqual(snapshots(index, index.resource), [
    { kind: 'local', id: 'efgh.ts', timestamp: 2 }, { kind: 'local', id: 'abcd.ts', timestamp: 1 }
  ]);
});

test('both local history commands are registered and focus the selected Timeline', async () => {
  const commands = new Map(), calls = [];
  registerLocalHistory({ workspace: { isTrusted: true }, Uri: { file: f => f }, commands: {
    registerCommand: (id, fn) => commands.set(id, fn),
    executeCommand: (...args) => calls.push(args)
  } }, { subscriptions: [] }, () => '/repo');
  assert.ok(commands.has('ideaGitGraph.compareLocalHistory'));
  const show = commands.get('ideaGitGraph.showLocalHistory');
  await show({ root: '/repo', historyPath: '../bad' });
  await show({ root: '/repo', historyPath: 'a' });
  assert.deepEqual(calls, [['files.openTimeline', '/repo/a'], ['timeline.focus']]);
});

test('File History compares the latest snapshot or the explicitly selected one', async t => {
  const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
  const { join } = require('node:path');
  const root = await mkdtemp(join(require('node:os').tmpdir(), 'local-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resource = 'file:///repo/a';
  const uri = { scheme: 'file', toString: () => resource };
  const folder = join(root, 'History', historyKey(resource));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'entries.json'), JSON.stringify({ resource, entries: [
    { id: 'abcd', timestamp: 1 }, { id: 'efgh', timestamp: 2 }
  ] }));
  const commands = new Map(), calls = [];
  registerLocalHistory({ workspace: { isTrusted: true }, Uri: { file: () => uri }, commands: {
    registerCommand: (id, fn) => commands.set(id, fn),
    executeCommand: (...args) => calls.push(args)
  } }, { subscriptions: [], globalStorageUri: { scheme: 'file', fsPath: join(root, 'globalStorage', 'extension') } }, () => undefined);
  historyFiles.set('panel', '/repo/a');
  t.after(() => historyFiles.delete('panel'));
  const compare = commands.get('ideaGitGraph.compareLocalHistory');
  await compare({ historyPanel: 'panel' });
  await compare({ historyPanel: 'panel', snapshot: 'abcd' });
  assert.deepEqual(calls, ['efgh', 'abcd'].map(handle => ['workbench.action.localHistory.compareWithFile', { uri, handle }]));
});
