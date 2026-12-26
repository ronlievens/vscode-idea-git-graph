import { test } from 'node:test';
import assert from 'node:assert/strict';
import { graphColumns, presentationSettings } from '../src/graphPresentation';
import { tracksLfs } from '../src/lfs';

test('column configuration keeps order, rejects unknown keys and preserves a usable fallback', () => {
  assert.deepEqual(graphColumns(['hash', 'date', 'hash', true, 'unknown', 'graph']), ['hash', 'date', 'graph']);
  assert.deepEqual(graphColumns([]), ['graph', 'subject', 'author', 'date']);
  assert.deepEqual(graphColumns(undefined, true), ['graph', 'repo', 'subject', 'author', 'date']);
  assert.deepEqual(graphColumns(['author'], true), ['author']);
});

test('column changes preserve setting scope and cannot enable remote images via the webview', async () => {
  const calls: unknown[][] = [];
  const config = { inspect: () => ({ workspaceValue: ['subject'] }), update: async (...args: unknown[]) => { calls.push(args); } };
  const settings = presentationSettings({ workspace: { getConfiguration: () => config }, ConfigurationTarget: { Workspace: 2 } } as any, {} as any, false);
  await settings.update({ type: 'setColumns', columns: ['repo', 'author', 'subject'] });
  await settings.update({ type: 'setGraphOption', key: 'unknownOption', value: true });
  assert.deepEqual(calls, [['graph.columns', ['repo', 'author', 'subject'], 2]]);
});

test('LFS rules require an active filter attribute', () => {
  assert.ok(tracksLfs('*.png diff=lfs filter=lfs -text\r\n'));
  assert.ok(!tracksLfs('  # *.png filter=lfs\n*.txt filter=lfs-other'));
});
