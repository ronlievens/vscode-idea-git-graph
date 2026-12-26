import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../src/gitService';
test('dashboard opens only current conflicts in the native merge editor', async ctx => {
  const cwd = await mkdtemp(join(tmpdir(), 'idea-merge-panel-'));
  ctx.after(() => rm(cwd, { recursive:true, force:true }));
  const run = (args: string[], input = '') => execFileSync('git', args, {cwd, input}).toString();
  run(['init','-q']);
  const name = 'conflict.txt';
  const entries = ['base','left','right'].map((value, i) =>
    '100644 ' + run(['hash-object','-w','--stdin'], value).trim() + ' ' + (i+1) + '\t' + name + '\n');
  run(['update-index','--index-info'], entries.join(''));
  const { writeFile, readFile } = await import('node:fs/promises');
  const path = join(cwd, name);
  await writeFile(path, 'before');
  const messages: any[] = [], errors: string[] = [];
  let receive!: (message: object) => Promise<void>;
  const opened: string[][] = [];
  const webview = {
    html: '', cspSource: 'test',
    onDidReceiveMessage(handler: typeof receive) { receive = handler; return { dispose() { } }; },
    postMessage(data: object) { messages.push(data); }
  };
  const selections: [string, number][] = [];
  const vscode = {
    Range: class { constructor(public line: number) {} },
    ViewColumn: { Active: 1 }, workspace: { isTrusted: true, textDocuments: [] },
    Uri: { file: (file: string) => file },
    commands: { executeCommand: (...args: string[]) => opened.push(args) },
    window: {
      showTextDocument(file: string, options: { selection: { line: number } }) {
        selections.push([file, options.selection.line]);
      },
      createWebviewPanel: () => ({ webview, onDidDispose() { } }),
      showErrorMessage(message: string) { errors.push(message); }
    }
  };
  const loader = require('node:module');
  const original = loader._load;
  let panel: typeof import('../src/mergePanel');
  try {
    loader._load = function(id: string, ...args: unknown[]) {
      return id === 'vscode' ? vscode : original.call(this, id, ...args);
    };
    panel = require('../src/mergePanel');
  } finally { loader._load = original; }
  await panel.openMergePanel(new GitService(cwd), { label:'Conflicts', conflicts:[name] }, async () => {}, name);
  await receive({ type:'ready' });
  assert.deepEqual(opened, [['git.openMergeEditor', path]]);
  assert.ok(messages.some(m => m.type === 'status' && m.files[0].unresolved));
  await receive({ type: 'open', name: '../outside' });
  await receive({ type: 'open', name: 'other.txt' });
  run(['add', '--', name]);
  await receive({ type: 'open', name });
  assert.equal(opened.length, 1);
  assert.equal(messages.filter(m => m.type === 'status').at(-1).files[0].unresolved, false);
  assert.equal(await readFile(path, 'utf8'), 'before');
  assert.deepEqual(errors, []);
  const second = join(cwd, 'second.txt');
  const block = '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> branch\n';
  await writeFile(path, block.repeat(2));
  await writeFile(second, block);
  run(['update-index', '--index-info'], entries.join('') + entries.join('').split(name).join('second.txt'));
  for (const type of ['next', 'next', 'next', 'next', 'previous']) await receive({ type });
  assert.deepEqual(selections, [[path, 0], [path, 5], [second, 0], [path, 0], [second, 0]]);
  assert.deepEqual(errors, []);
});
